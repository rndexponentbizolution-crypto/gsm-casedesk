import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { DriveError } from './google-drive';
import { reportError } from './instrument';
import { lusaka } from './lusaka';
import { PrismaService } from './prisma.service';
import { isQueryType, QUERY_TYPES } from './query-types';
import { SERVABLE, ScanStatus } from './scanner';
import { driveFileId, StorageService } from './storage';

const SWEEP_MS = 15_000;
const BATCH = 50;
/** A file that failed to file is tried again after this long. */
const RETRY_MS = 5 * 60_000;
// Only one instance files at a time.
const FILING_LOCK_KEY = 7342003;

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'video/mp4': 'mp4',
};

const FROM = {
  INBOUND: 'Field agent',
  OUTBOUND: 'Staff',
  INTERNAL: 'Internal',
} as const;

/** "GSM-000123 PIN reset", or just the reference while the query type is unknown. */
export function ticketFolderName(reference: string, queryType: string | null) {
  return isQueryType(queryType) && queryType !== 'OTHER'
    ? `${reference} ${QUERY_TYPES[queryType].label}`
    : reference;
}

/** "03 Field agent 2026-12-10 09.41 - IMG_2024.jpg" */
export function filedName(
  sequence: number,
  direction: keyof typeof FROM,
  at: Date,
  name: string,
  mimeType: string,
) {
  const when = lusaka(at);
  const extension = EXTENSIONS[mimeType.split(';')[0].trim()];
  const withExtension =
    extension && !/\.[a-z0-9]{2,5}$/i.test(name)
      ? `${name}.${extension}`
      : name;
  return `${String(sequence).padStart(2, '0')} ${FROM[direction]} ${when.date} ${when.hour}.${when.minute} - ${withExtension}`;
}

/**
 * Drive storage only: moves each new file from "Incoming" into
 *   CaseDesk / <year> / <"12 December"> / <"GSM-000123 PIN reset"> /
 * numbered in arrival order, once its message belongs to a ticket. Files that
 * failed the virus scan go to "Quarantine" instead. Names never hold phone numbers.
 */
@Injectable()
export class DriveFilingService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('DriveFiling');
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly retryAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  onModuleInit() {
    // Tests call sweep() themselves.
    if (
      this.storage.kind !== 'drive' ||
      process.env.WORKERS_ENABLED === 'false' ||
      process.env.JEST_WORKER_ID
    )
      return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Files what is waiting. Returns how many files were filed. */
  async sweep(): Promise<number> {
    const drive = this.storage.drive;
    if (!drive || this.running) return 0;
    this.running = true;
    try {
      // The transaction only holds the lock and reads: writes go outside it, so no
      // ticket row stays locked while Drive is slow.
      return await this.prisma.$transaction(
        async (tx) => {
          const [{ locked }] = await tx.$queryRaw<
            Array<{ locked: boolean }>
          >`SELECT pg_try_advisory_xact_lock(${FILING_LOCK_KEY}) AS locked`;
          if (!locked) return 0;
          const waiting = await tx.attachment.findMany({
            where: { filedAt: null, storageKey: { startsWith: 'gdrive:' } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: BATCH,
            include: {
              message: {
                select: {
                  direction: true,
                  createdAt: true,
                  ticket: {
                    select: {
                      id: true,
                      reference: true,
                      queryType: true,
                      createdAt: true,
                      driveFolderId: true,
                    },
                  },
                },
              },
            },
          });
          let filed = 0;
          const folders = new Map<string, string>();
          for (const file of waiting) {
            if ((this.retryAt.get(file.id) ?? 0) > Date.now()) continue;
            const { ticket } = file.message;
            const fileId = driveFileId(file.storageKey!)!;
            try {
              if (!SERVABLE.includes(file.scanStatus as ScanStatus)) {
                await drive.move(
                  fileId,
                  await drive.folder(['Quarantine']),
                  `${ticket.reference} - ${file.name}`,
                );
              } else {
                const sequence =
                  (await tx.attachment.count({
                    // Numbered among the files in the ticket's folder only.
                    where: {
                      message: { ticketId: ticket.id },
                      storageKey: { not: null },
                      scanStatus: { in: SERVABLE },
                      OR: [
                        { createdAt: { lt: file.createdAt } },
                        { createdAt: file.createdAt, id: { lt: file.id } },
                      ],
                    },
                  })) + 1;
                const name = filedName(
                  sequence,
                  file.message.direction,
                  file.message.createdAt,
                  file.name,
                  file.mimeType,
                );
                const folderFor = async (fresh = false) => {
                  const known =
                    folders.get(ticket.id) ??
                    (fresh ? null : ticket.driveFolderId);
                  if (known) return known;
                  const when = lusaka(ticket.createdAt);
                  const id = await drive.folder([
                    when.year,
                    when.monthFolder,
                    ticketFolderName(ticket.reference, ticket.queryType),
                  ]);
                  await this.prisma.ticket.update({
                    where: { id: ticket.id },
                    data: { driveFolderId: id },
                  });
                  folders.set(ticket.id, id);
                  return id;
                };
                try {
                  await drive.move(fileId, await folderFor(), name);
                } catch (error) {
                  // The ticket's folder was deleted by hand: make a new one.
                  if (!(error instanceof DriveError && error.status === 404))
                    throw error;
                  folders.delete(ticket.id);
                  drive.forgetFolders();
                  await drive.move(fileId, await folderFor(true), name);
                }
              }
              await this.prisma.attachment.update({
                where: { id: file.id },
                data: { filedAt: new Date() },
              });
              this.retryAt.delete(file.id);
              filed++;
            } catch (error) {
              this.retryAt.set(file.id, Date.now() + RETRY_MS);
              this.log.warn(
                `Could not file attachment ${file.id} (${ticket.reference}) in Drive: ${(error as Error).message}`,
              );
              reportError(error, 'drive-filing');
            }
          }
          return filed;
        },
        { timeout: 10 * 60_000, maxWait: 10_000 },
      );
    } finally {
      this.running = false;
    }
  }
}
