/**
 * Connects CaseDesk to a Google account's Drive, once: you sign in to Google in your
 * browser and this prints the GOOGLE_DRIVE_REFRESH_TOKEN for the API's settings.
 * See docs/GOOGLE_DRIVE.md for creating the OAuth client first.
 *
 *   npm run drive:connect -w apps/api
 *
 * Needs GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET (root .env, or the
 * environment). Asks only for drive.file: CaseDesk can then see and change the files
 * it creates, and nothing else in the Drive.
 */
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { loadEnv } from '../load-env';
import { DRIVE_SCOPE, DriveClient } from '../google-drive';

// src/cli and dist/cli are both two levels below apps/api.
loadEnv(resolve(__dirname, '..', '..'));

async function main() {
  const clientId = process.env.GOOGLE_DRIVE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret)
    throw new Error(
      'Set GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET first (in the root .env). docs/GOOGLE_DRIVE.md shows how to create them.',
    );

  const state = randomBytes(16).toString('hex');
  // A "Desktop app" OAuth client accepts any loopback port.
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  const consent = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  consent.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: DRIVE_SCOPE,
    // offline + consent: Google returns a refresh token every time.
    access_type: 'offline',
    prompt: 'consent',
    state,
  }).toString();

  console.log(
    '\nOpen this link in a browser, sign in with the Google account that will own CaseDesk files, and allow access:\n',
  );
  console.log(`${consent.toString()}\n`);
  console.log('Waiting for Google (Ctrl+C to give up)...');

  const code = await new Promise<string>((done, fail) => {
    server.on('request', (request, response) => {
      const url = new URL(request.url ?? '/', redirectUri);
      if (url.pathname !== '/') {
        response.writeHead(404).end();
        return;
      }
      const error = url.searchParams.get('error');
      const received = url.searchParams.get('code');
      const ok = !error && received && url.searchParams.get('state') === state;
      response
        .writeHead(ok ? 200 : 400, { 'content-type': 'text/plain' })
        .end(
          ok
            ? 'CaseDesk is connected to Google Drive. You can close this tab and return to the terminal.'
            : `Not connected: ${error ?? 'unexpected reply'}. Return to the terminal.`,
        );
      if (ok) done(received);
      else
        fail(
          new Error(
            `Google did not grant access: ${error ?? 'state mismatch'}`,
          ),
        );
    });
  }).finally(() => server.close());

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    }),
  });
  const tokens = (await response.json()) as {
    refresh_token?: string;
    scope?: string;
    error_description?: string;
    error?: string;
  };
  if (!response.ok || !tokens.refresh_token)
    throw new Error(
      `Google did not return a refresh token: ${tokens.error_description ?? tokens.error ?? `HTTP ${response.status}`}`,
    );
  if (!tokens.scope?.split(' ').includes(DRIVE_SCOPE))
    throw new Error(
      'Drive access was not granted (the box for "See, edit, create and delete only the specific Google Drive files you use with this app" must be ticked). Run this again.',
    );

  // Prove it works: find or create the CaseDesk folder.
  const drive = new DriveClient({
    clientId,
    clientSecret,
    refreshToken: tokens.refresh_token,
    rootFolderId: process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID?.trim() || null,
    rootFolderName: process.env.GOOGLE_DRIVE_ROOT_FOLDER?.trim() || 'CaseDesk',
  });
  const root = await drive.folder([]);

  console.log('\nConnected. The CaseDesk folder in Drive is:');
  console.log(`  https://drive.google.com/drive/folders/${root}\n`);
  console.log(
    'Put this in the API settings (Railway variables, or the root .env locally). Treat it like a password:\n',
  );
  console.log(`GOOGLE_DRIVE_REFRESH_TOKEN=${tokens.refresh_token}\n`);
}

main().catch((error: Error) => {
  console.error(`\n${error.message}`);
  process.exit(1);
});
