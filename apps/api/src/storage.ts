import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { messagingMode } from './config';
import {
  DriveApi,
  DriveClient,
  DriveError,
  driveRetentionMode,
  driveSettings,
} from './google-drive';
import { lusaka } from './lusaka';

/** Where attachment bytes live. Attachment rows hold only the key. */
export interface ObjectStore {
  /**
   * Stores a file and returns the key to keep in the Attachment row: `key` itself,
   * or the store's own reference (Drive: "gdrive:<file id>"). `name` is the file's
   * display name, for stores people browse.
   */
  put(
    key: string,
    body: Buffer,
    contentType: string,
    name?: string,
  ): Promise<string>;
  get(key: string): Promise<Buffer>;
  /** Removes an object; succeeds if it is already gone. */
  delete(key: string): Promise<void>;
}

/** Drive folders, below the CaseDesk folder. */
export const DRIVE_FOLDERS = {
  /** New files, until the filing worker moves them to their ticket's folder. */
  incoming: 'Incoming',
  /** Files of tickets removed by the retention job, for a person to delete. */
  archive: 'Retention archive',
  audit: 'Audit log',
} as const;

const DRIVE_PREFIX = 'gdrive:';

/** The Drive file id in a "gdrive:<id>" storage key, or null for other stores' keys. */
export const driveFileId = (key: string) =>
  key.startsWith(DRIVE_PREFIX) ? key.slice(DRIVE_PREFIX.length) : null;

/** S3-compatible storage: MinIO locally, any S3 API in production. */
class S3Store implements ObjectStore {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  async ensureBucket(log: Logger) {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      try {
        await this.client.send(
          new CreateBucketCommand({ Bucket: this.bucket }),
        );
        log.log(`Created storage bucket "${this.bucket}"`);
      } catch (error) {
        // Production credentials often may not create buckets; uploads will
        // surface the real problem if the bucket is genuinely missing.
        log.warn(
          `Could not verify or create bucket "${this.bucket}": ${(error as Error).message}`,
        );
      }
    }
  }

  async put(key: string, body: Buffer, contentType: string) {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        // AWS S3 encrypts at rest by default; opt in for providers that need the
        // header. (MinIO rejects it unless a KMS is configured.)
        ServerSideEncryption:
          process.env.S3_SSE === 'AES256' ? 'AES256' : undefined,
      }),
    );
    return key;
  }

  async get(key: string) {
    const result = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    return Buffer.from(await result.Body!.transformToByteArray());
  }

  async delete(key: string) {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }
}

/** Simulation-only fallback when no bucket is configured. Lost on restart. */
class MemoryStore implements ObjectStore {
  private readonly objects = new Map<string, Buffer>();
  put(key: string, body: Buffer) {
    this.objects.set(key, body);
    return Promise.resolve(key);
  }
  get(key: string) {
    const body = this.objects.get(key);
    return body
      ? Promise.resolve(body)
      : Promise.reject(new Error(`No stored object ${key}`));
  }
  delete(key: string) {
    this.objects.delete(key);
    return Promise.resolve();
  }
}

/**
 * Google Drive: new files go to "Incoming" (named by arrival time) and the filing
 * worker (drive-filing.ts) moves them into month and ticket folders.
 */
export class DriveStore implements ObjectStore {
  constructor(readonly drive: DriveApi) {}

  private id(key: string) {
    const id = driveFileId(key);
    if (!id)
      throw new Error(
        `Stored file ${key} is not in Google Drive (it was stored before Drive was turned on).`,
      );
    return id;
  }

  async put(_key: string, body: Buffer, contentType: string, name?: string) {
    const when = lusaka(new Date());
    const fileName = `${when.date} ${when.hour}.${when.minute} ${name ?? 'attachment'}`;
    const upload = async () =>
      this.drive.upload(
        await this.drive.folder([DRIVE_FOLDERS.incoming]),
        fileName,
        contentType,
        body,
      );
    let id: string;
    try {
      id = await upload();
    } catch (error) {
      // The remembered folder was deleted by hand: find or recreate it once.
      if (!(error instanceof DriveError && error.status === 404)) throw error;
      this.drive.forgetFolders();
      id = await upload();
    }
    return `${DRIVE_PREFIX}${id}`;
  }

  get(key: string) {
    return this.drive.download(this.id(key));
  }

  delete(key: string) {
    return this.drive.remove(this.id(key));
  }

  /**
   * Moves a file to "Retention archive/<today>/<ticket reference>", and removes
   * the ticket folder it came from once that is empty.
   */
  async archive(key: string, ticketReference: string) {
    const target = await this.drive.folder([
      DRIVE_FOLDERS.archive,
      lusaka(new Date()).date,
      ticketReference,
    ]);
    const previous = await this.drive.move(this.id(key), target);
    const incoming = await this.drive.folder([DRIVE_FOLDERS.incoming]);
    for (const folder of previous)
      if (folder !== incoming && (await this.drive.isEmpty(folder)))
        await this.drive.remove(folder);
  }
}

@Injectable()
export class StorageService implements OnModuleInit, ObjectStore {
  private readonly log = new Logger('Storage');
  private store: ObjectStore;
  readonly kind: 'drive' | 's3' | 'memory';
  /** The Drive connection when GOOGLE_DRIVE_* is set (also used for audit exports). */
  readonly drive: DriveApi | null;

  constructor() {
    const bucket = process.env.S3_BUCKET?.trim();
    const drive = driveSettings();
    this.drive = drive ? new DriveClient(drive) : null;
    if (this.drive) {
      this.store = new DriveStore(this.drive);
      this.kind = 'drive';
    } else if (bucket) {
      const client = new S3Client({
        endpoint: process.env.S3_ENDPOINT || undefined,
        region: process.env.S3_REGION || 'us-east-1',
        forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
        credentials:
          process.env.S3_ACCESS_KEY && process.env.S3_SECRET_KEY
            ? {
                accessKeyId: process.env.S3_ACCESS_KEY,
                secretAccessKey: process.env.S3_SECRET_KEY,
              }
            : undefined,
      });
      this.store = new S3Store(client, bucket);
      this.kind = 's3';
    } else {
      if (messagingMode() === 'live')
        throw new Error(
          'Google Drive (GOOGLE_DRIVE_*) or S3_BUCKET is required when SIMULATION_ENABLED=false',
        );
      this.store = new MemoryStore();
      this.kind = 'memory';
    }
  }

  async onModuleInit() {
    if (this.store instanceof S3Store) await this.store.ensureBucket(this.log);
    else if (this.store instanceof DriveStore) {
      // Check the sign-in now, so a bad token shows up in the startup log.
      try {
        await this.store.drive.folder([DRIVE_FOLDERS.incoming]);
        this.log.log('Attachments are stored in Google Drive.');
      } catch (error) {
        this.log.error(
          `Google Drive is not reachable: ${(error as Error).message}`,
        );
      }
    } else
      this.log.warn(
        'S3_BUCKET not set: simulation attachments are kept in memory only.',
      );
  }

  put(key: string, body: Buffer, contentType: string, name?: string) {
    return this.store.put(key, body, contentType, name);
  }

  get(key: string) {
    return this.store.get(key);
  }

  delete(key: string) {
    return this.store.delete(key);
  }

  /**
   * Retention: on Drive (unless DRIVE_RETENTION_MODE=delete) the file moves to the
   * retention archive for a person to delete; everywhere else it is deleted.
   * Returns what happened.
   */
  async retire(
    key: string,
    ticketReference: string,
  ): Promise<'archived' | 'deleted'> {
    if (
      this.store instanceof DriveStore &&
      driveRetentionMode() === 'archive'
    ) {
      await this.store.archive(key, ticketReference);
      return 'archived';
    }
    await this.store.delete(key);
    return 'deleted';
  }
}
