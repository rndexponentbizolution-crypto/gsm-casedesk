import {
  DriveClient,
  DriveSettings,
  driveRetentionMode,
  driveSettings,
  exportIntervalMinutes,
  quoteQuery,
} from './google-drive';

const SETTINGS: DriveSettings = {
  clientId: 'client',
  clientSecret: 'secret',
  refreshToken: 'refresh',
  rootFolderId: null,
  rootFolderName: 'CaseDesk',
};

type Call = { url: string; init: RequestInit };

/** A scripted fetch: each handler answers the calls whose URL matches it. */
function fakeFetch(
  handlers: Array<[RegExp, (call: Call) => Response | Promise<Response>]>,
) {
  const calls: Call[] = [];
  const fn = (input: string | URL | Request, init: RequestInit = {}) => {
    const call = { url: String(input), init };
    calls.push(call);
    const handler = handlers.find(([pattern]) => pattern.test(call.url));
    if (!handler) throw new Error(`Unexpected request ${call.url}`);
    return Promise.resolve(handler[1](call));
  };
  return { fetch: fn as unknown as typeof fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const token = (): Response =>
  json({ access_token: 'access-1', expires_in: 3600 });

describe('Drive settings', () => {
  it('is off when nothing is set, and refuses half a configuration', () => {
    expect(driveSettings({})).toBeNull();
    expect(() => driveSettings({ GOOGLE_DRIVE_CLIENT_ID: 'x' })).toThrow(
      /also set GOOGLE_DRIVE_CLIENT_SECRET, GOOGLE_DRIVE_REFRESH_TOKEN/,
    );
    expect(
      driveSettings({
        GOOGLE_DRIVE_CLIENT_ID: 'a',
        GOOGLE_DRIVE_CLIENT_SECRET: 'b',
        GOOGLE_DRIVE_REFRESH_TOKEN: 'c',
      }),
    ).toEqual({
      clientId: 'a',
      clientSecret: 'b',
      refreshToken: 'c',
      rootFolderId: null,
      rootFolderName: 'CaseDesk',
    });
  });

  it('archives retired files by default and checks the export interval', () => {
    expect(driveRetentionMode({})).toBe('archive');
    expect(driveRetentionMode({ DRIVE_RETENTION_MODE: 'Delete' })).toBe(
      'delete',
    );
    expect(() => driveRetentionMode({ DRIVE_RETENTION_MODE: 'keep' })).toThrow(
      /archive" or "delete/,
    );
    expect(exportIntervalMinutes({})).toBe(60);
    expect(exportIntervalMinutes({ AUDIT_EXPORT_MINUTES: '15' })).toBe(15);
    expect(() => exportIntervalMinutes({ AUDIT_EXPORT_MINUTES: '1' })).toThrow(
      /5 or more/,
    );
  });

  it('quotes names safely in Drive searches', () => {
    expect(quoteQuery("O'Brien \\ co")).toBe("'O\\'Brien \\\\ co'");
  });
});

describe('DriveClient', () => {
  it('signs in once, finds or creates each folder once, and uploads', async () => {
    const created: string[] = [];
    const { fetch, calls } = fakeFetch([
      [/oauth2\.googleapis\.com\/token/, token],
      [
        /drive\/v3\/files\?q=/,
        (call) => {
          const q = new URL(call.url).searchParams.get('q')!;
          // The CaseDesk folder exists already; nothing below it does.
          return json({
            files: q.includes("name = 'CaseDesk'") ? [{ id: 'root-id' }] : [],
          });
        },
      ],
      [
        /drive\/v3\/files\?fields=id/,
        (call) => {
          const body = JSON.parse(call.init.body as string) as {
            name: string;
            parents: string[];
          };
          created.push(`${body.parents[0]}/${body.name}`);
          return json({ id: `${body.name}-id` });
        },
      ],
      [/upload\/drive\/v3\/files/, () => json({ id: 'file-id' })],
    ]);
    const drive = new DriveClient(SETTINGS, fetch, 1);

    const [a, b] = await Promise.all([
      drive.folder(['2026', '12 December']),
      drive.folder(['2026', '12 December']),
    ]);
    expect(a).toBe('12 December-id');
    expect(b).toBe(a);
    expect(created).toEqual(['root-id/2026', '2026-id/12 December']);
    expect(
      await drive.upload(a, 'nrc.jpg', 'image/jpeg', Buffer.from('JPEG')),
    ).toBe('file-id');

    expect(calls.filter((call) => /token/.test(call.url))).toHaveLength(1);
    const upload = calls.find((call) => /upload/.test(call.url))!;
    expect((upload.init.headers as Record<string, string>).authorization).toBe(
      'Bearer access-1',
    );
    const body = (upload.init.body as Buffer).toString();
    expect(body).toContain('"name":"nrc.jpg","parents":["12 December-id"]');
    expect(body).toContain('Content-Type: image/jpeg\r\n\r\nJPEG\r\n');
  });

  it('explains a revoked or expired refresh token', async () => {
    const { fetch } = fakeFetch([
      [/token/, () => json({ error: 'invalid_grant' }, 400)],
    ]);
    await expect(
      new DriveClient(SETTINGS, fetch, 1).folder([]),
    ).rejects.toThrow(/expired because the OAuth app is still in "Testing"/);
  });

  it('retries rate limits, refreshes an expired token, and ignores deleting what is gone', async () => {
    let tries = 0;
    let tokens = 0;
    const { fetch } = fakeFetch([
      [
        /token/,
        () => json({ access_token: `access-${++tokens}`, expires_in: 3600 }),
      ],
      [
        /files\/busy\?alt=media/,
        (call) => {
          tries++;
          if (tries === 1) return json({ error: {} }, 429);
          if (tries === 2) return json({ error: { message: 'expired' } }, 401);
          expect(
            (call.init.headers as Record<string, string>).authorization,
          ).toBe('Bearer access-2');
          return new Response('bytes');
        },
      ],
      [
        /files\/gone$/,
        () => json({ error: { message: 'File not found' } }, 404),
      ],
      [/files\/broken$/, () => json({ error: { message: 'Denied' } }, 403)],
    ]);
    const drive = new DriveClient(SETTINGS, fetch, 1);
    expect((await drive.download('busy')).toString()).toBe('bytes');
    expect(tries).toBe(3);
    await expect(drive.remove('gone')).resolves.toBeUndefined();
    await expect(drive.remove('broken')).rejects.toThrow(
      'Google Drive: HTTP 403 Denied',
    );
  });
});
