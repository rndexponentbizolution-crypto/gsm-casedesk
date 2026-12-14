/**
 * A small Google Drive client (Drive API v3 over fetch), signed in as one Google
 * account with an OAuth refresh token: see `npm run drive:connect` and
 * docs/GOOGLE_DRIVE.md. CaseDesk asks only for the `drive.file` scope, so it can see
 * and change the files and folders it created itself, and nothing else in the Drive.
 */

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER = 'application/vnd.google-apps.folder';
const API = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export interface DriveSettings {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** An existing folder (made by CaseDesk) to keep everything in. */
  rootFolderId: string | null;
  /** Otherwise this folder in My Drive is found or created. */
  rootFolderName: string;
}

/**
 * Reads GOOGLE_DRIVE_* settings. null when Drive is not configured at all; throws
 * when it is half-configured, so a typo can't silently send files elsewhere.
 */
export function driveSettings(
  env: NodeJS.ProcessEnv = process.env,
): DriveSettings | null {
  const clientId = env.GOOGLE_DRIVE_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.GOOGLE_DRIVE_CLIENT_SECRET?.trim() ?? '';
  const refreshToken = env.GOOGLE_DRIVE_REFRESH_TOKEN?.trim() ?? '';
  if (!clientId && !clientSecret && !refreshToken) return null;
  const missing = [
    !clientId && 'GOOGLE_DRIVE_CLIENT_ID',
    !clientSecret && 'GOOGLE_DRIVE_CLIENT_SECRET',
    !refreshToken && 'GOOGLE_DRIVE_REFRESH_TOKEN',
  ].filter(Boolean);
  if (missing.length)
    throw new Error(
      `Google Drive is partly configured: also set ${missing.join(', ')} (npm run drive:connect prints the refresh token).`,
    );
  return {
    clientId,
    clientSecret,
    refreshToken,
    rootFolderId: env.GOOGLE_DRIVE_ROOT_FOLDER_ID?.trim() || null,
    rootFolderName: env.GOOGLE_DRIVE_ROOT_FOLDER?.trim() || 'CaseDesk',
  };
}

/** What the retention job does with a closed ticket's files on Drive. */
export function driveRetentionMode(
  env: NodeJS.ProcessEnv = process.env,
): 'archive' | 'delete' {
  const value = env.DRIVE_RETENTION_MODE?.trim().toLowerCase() || 'archive';
  if (value !== 'archive' && value !== 'delete')
    throw new Error(
      `DRIVE_RETENTION_MODE must be "archive" or "delete", not "${value}".`,
    );
  return value;
}

/** Minutes between copies: AUDIT_EXPORT_MINUTES, default 60. */
export function exportIntervalMinutes(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.AUDIT_EXPORT_MINUTES?.trim();
  if (!raw) return 60;
  if (!/^\d+$/.test(raw) || Number(raw) < 5)
    throw new Error(
      `AUDIT_EXPORT_MINUTES must be a whole number of minutes, 5 or more, not "${raw}".`,
    );
  return Number(raw);
}

/** What CaseDesk needs from Drive. DriveClient talks to Google; tests use a fake. */
export interface DriveApi {
  /** The id of the folder at `path` below the CaseDesk folder, creating what is missing. */
  folder(path: string[]): Promise<string>;
  upload(
    parentId: string,
    name: string,
    mimeType: string,
    body: Buffer,
  ): Promise<string>;
  download(fileId: string): Promise<Buffer>;
  /** Moves a file into another folder, optionally renaming it. Returns its old parents. */
  move(fileId: string, parentId: string, name?: string): Promise<string[]>;
  /** Whether a folder still holds anything (trashed items don't count). */
  isEmpty(folderId: string): Promise<boolean>;
  /** Deletes permanently (not to the bin). Succeeds if it is already gone. */
  remove(fileId: string): Promise<void>;
  /** Drops remembered folder ids, e.g. after someone deleted a folder by hand. */
  forgetFolders(): void;
}

export class DriveError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Escapes a value for a single-quoted string in a Drive search query. */
export const quoteQuery = (value: string) =>
  `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

type Fetch = typeof fetch;

export class DriveClient implements DriveApi {
  private token: { value: string; expiresAt: number } | null = null;
  private tokenRequest: Promise<string> | null = null;
  /** "parentId/name" -> folder id. Promises, so concurrent callers share one create. */
  private readonly folders = new Map<string, Promise<string>>();
  private rootId: Promise<string> | null = null;

  constructor(
    private readonly settings: DriveSettings,
    private readonly fetchImpl: Fetch = fetch,
    private readonly retryDelayMs = 1000,
  ) {}

  /** A current access token, refreshed a minute before it expires. */
  async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt - 60_000 > Date.now())
      return this.token.value;
    this.tokenRequest ??= this.refresh().finally(() => {
      this.tokenRequest = null;
    });
    return this.tokenRequest;
  }

  private async refresh(): Promise<string> {
    const response = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: this.settings.clientId,
        client_secret: this.settings.clientSecret,
        refresh_token: this.settings.refreshToken,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!response.ok || !data.access_token) {
      if (data.error === 'invalid_grant')
        throw new DriveError(
          'Google refused the Drive refresh token (invalid_grant): it was revoked, or it expired because the OAuth app is still in "Testing" (Google expires those tokens after 7 days). Publish the app, then run npm run drive:connect again.',
          response.status,
        );
      throw new DriveError(
        `Could not sign in to Google Drive: ${data.error_description ?? data.error ?? `HTTP ${response.status}`}`,
        response.status,
      );
    }
    this.token = {
      value: data.access_token,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
    };
    return data.access_token;
  }

  /**
   * One Drive API call. Retries rate limits and server errors (up to 4 tries) and
   * refreshes the token once on 401.
   */
  private async call(url: string, init: RequestInit = {}): Promise<Response> {
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      const response = await this.fetchImpl(url, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string>),
          authorization: `Bearer ${await this.accessToken()}`,
        },
        signal: AbortSignal.timeout(120_000),
      });
      if (response.ok) return response;
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        this.token = null;
        continue;
      }
      const retryable =
        response.status === 429 ||
        response.status >= 500 ||
        // Drive reports per-user rate limits as 403 with these reasons.
        (response.status === 403 &&
          /rateLimitExceeded|userRateLimitExceeded/.test(
            await response.clone().text(),
          ));
      if (retryable && attempt < 4) {
        await new Promise((done) =>
          setTimeout(done, this.retryDelayMs * 2 ** (attempt - 1)),
        );
        continue;
      }
      const detail = await response.text().catch(() => '');
      let message = detail;
      try {
        message =
          (JSON.parse(detail) as { error?: { message?: string } }).error
            ?.message ?? detail;
      } catch {
        /* not JSON */
      }
      throw new DriveError(
        `Google Drive: HTTP ${response.status} ${message}`.trim(),
        response.status,
      );
    }
  }

  private async json<T>(url: string, init?: RequestInit): Promise<T> {
    return (await (await this.call(url, init)).json()) as T;
  }

  /** The CaseDesk folder: GOOGLE_DRIVE_ROOT_FOLDER_ID, or found/created by name in My Drive. */
  root(): Promise<string> {
    this.rootId ??= (async () => {
      if (this.settings.rootFolderId) return this.settings.rootFolderId;
      return this.child('root', this.settings.rootFolderName);
    })().catch((error) => {
      this.rootId = null;
      throw error;
    });
    return this.rootId;
  }

  async folder(path: string[]): Promise<string> {
    let parent = await this.root();
    for (const name of path) parent = await this.child(parent, name);
    return parent;
  }

  /** The folder `name` inside `parentId`, created if missing. */
  private child(parentId: string, name: string): Promise<string> {
    const key = `${parentId}/${name}`;
    let id = this.folders.get(key);
    if (!id) {
      id = this.findOrCreateFolder(parentId, name).catch((error) => {
        this.folders.delete(key);
        throw error;
      });
      this.folders.set(key, id);
    }
    return id;
  }

  private async findOrCreateFolder(parentId: string, name: string) {
    const q = `name = ${quoteQuery(name)} and ${quoteQuery(parentId)} in parents and mimeType = '${FOLDER}' and trashed = false`;
    const found = await this.json<{ files: Array<{ id: string }> }>(
      `${API}?${new URLSearchParams({ q, fields: 'files(id)', pageSize: '1', spaces: 'drive' })}`,
    );
    if (found.files[0]) return found.files[0].id;
    const created = await this.json<{ id: string }>(`${API}?fields=id`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER, parents: [parentId] }),
    });
    return created.id;
  }

  async upload(
    parentId: string,
    name: string,
    mimeType: string,
    body: Buffer,
  ): Promise<string> {
    const boundary = `casedesk-${Math.random().toString(36).slice(2)}`;
    const metadata = JSON.stringify({ name, parents: [parentId], mimeType });
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
          `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
      ),
      body,
      Buffer.from(`\r\n--${boundary}--`),
    ]);
    const created = await this.json<{ id: string }>(
      `${UPLOAD}?uploadType=multipart&fields=id`,
      {
        method: 'POST',
        headers: { 'content-type': `multipart/related; boundary=${boundary}` },
        body: payload,
      },
    );
    return created.id;
  }

  async download(fileId: string): Promise<Buffer> {
    const response = await this.call(
      `${API}/${encodeURIComponent(fileId)}?alt=media`,
    );
    return Buffer.from(await response.arrayBuffer());
  }

  async move(fileId: string, parentId: string, name?: string) {
    const { parents = [] } = await this.json<{ parents?: string[] }>(
      `${API}/${encodeURIComponent(fileId)}?fields=parents`,
    );
    const params = new URLSearchParams({ fields: 'id' });
    params.set('addParents', parentId);
    const remove = parents.filter((parent) => parent !== parentId);
    if (remove.length) params.set('removeParents', remove.join(','));
    await this.call(`${API}/${encodeURIComponent(fileId)}?${params}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(name ? { name } : {}),
    });
    return remove;
  }

  async isEmpty(folderId: string) {
    const q = `${quoteQuery(folderId)} in parents and trashed = false`;
    const found = await this.json<{ files: unknown[] }>(
      `${API}?${new URLSearchParams({ q, fields: 'files(id)', pageSize: '1' })}`,
    );
    return found.files.length === 0;
  }

  forgetFolders() {
    this.folders.clear();
    this.rootId = null;
  }

  async remove(fileId: string) {
    try {
      await this.call(`${API}/${encodeURIComponent(fileId)}`, {
        method: 'DELETE',
      });
    } catch (error) {
      if (error instanceof DriveError && error.status === 404) return;
      throw error;
    }
  }
}
