// The whole platform for the end-to-end tests, on its own ports and in throwaway
// containers, so it never touches the development database, Keycloak or .env.
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'e2e', '.output');
export const WEB = 'http://localhost:3300';
const API = 'http://localhost:3301';
const KEYCLOAK = 'http://localhost:8180';
const SECRET = 'e2e-only-client-secret';
const containers = ['casedesk-e2e-postgres', 'casedesk-e2e-keycloak'];

export const ADMIN = { email: 'admin@example.test', name: 'Test Admin' };

/** Every setting is given a value (or blanked), so nothing is read from a real .env. */
export const env = {
  ...process.env,
  ...Object.fromEntries(
    ['ALERT_WEBHOOK_URL', 'CLAMAV_HOST', 'EMAIL_FROM', 'ESCALATION_EMAIL_TO', 'META_ACCESS_TOKEN', 'META_APP_SECRET', 'META_PHONE_NUMBER_ID', 'META_VERIFY_TOKEN', 'META_WABA_ID', 'S3_BUCKET', 'S3_ENDPOINT', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'SENTRY_AUTH_TOKEN', 'SENTRY_DSN', 'SMTP_PASSWORD', 'SMTP_USER', 'NEXT_PUBLIC_SENTRY_DSN'].map((key) => [key, '']),
  ),
  NODE_ENV: 'development',
  DATABASE_URL: 'postgresql://casedesk:casedesk@127.0.0.1:5544/casedesk_e2e',
  SIMULATION_ENABLED: 'true',
  EMAIL_ENABLED: 'false',
  PORT: '3301',
  WEB_ORIGIN: WEB,
  RATE_LIMIT_PER_MINUTE: '10000',
  KEYCLOAK_URL: KEYCLOAK,
  KEYCLOAK_ISSUER: `${KEYCLOAK}/realms/gsm-casedesk`,
  KEYCLOAK_REALM: 'gsm-casedesk',
  KEYCLOAK_AUDIENCE: 'gsm-casedesk-api',
  KEYCLOAK_ADMIN_CLIENT_ID: 'gsm-casedesk-admin',
  KEYCLOAK_ADMIN_CLIENT_SECRET: SECRET,
  NEXT_PUBLIC_API_URL: API,
  NEXT_PUBLIC_KEYCLOAK_URL: KEYCLOAK,
  NEXT_PUBLIC_KEYCLOAK_REALM: 'gsm-casedesk',
  NEXT_PUBLIC_KEYCLOAK_CLIENT_ID: 'gsm-casedesk-web',
};

const production = { ...env, NODE_ENV: 'production' };

const run = (command, args, options = {}) =>
  execFileSync(command, args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...options });
const node = (dir, script, args, options) =>
  run(process.execPath, [join(root, script), ...args], { cwd: join(root, dir), ...options });

async function until(what, check, seconds = 120) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    if (await Promise.resolve().then(check).catch(() => false)) return;
    if (Date.now() > end) throw new Error(`${what} did not start in ${seconds}s (logs: ${out})`);
    await new Promise((done) => setTimeout(done, 500));
  }
}
const answers = (url) => async () => (await fetch(url)).ok;

/** Keeps the containers' logs, for when something did not start. */
export function saveLogs() {
  for (const name of containers)
    try {
      writeFileSync(join(out, `${name}.log`), execFileSync('docker', ['logs', name], { stdio: ['ignore', 'pipe', 'pipe'] }));
    } catch {
      /* not there */
    }
}

export function removeContainers() {
  for (const name of containers)
    try {
      execFileSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
    } catch {
      /* not there */
    }
}

/** Starts everything and returns the first administrator's temporary password. */
export async function start() {
  mkdirSync(out, { recursive: true });
  for (const url of [`${API}/health`, WEB])
    if (await answers(url)().catch(() => false)) throw new Error(`Something is already running at ${url}`);
  removeContainers();
  // The development realm, but for this web address.
  const realm = mkdtempSync(join(tmpdir(), 'casedesk-e2e-'));
  chmodSync(realm, 0o755); // created private; Keycloak's container runs as another user
  writeFileSync(
    join(realm, 'gsm-casedesk-realm.json'),
    readFileSync(join(root, 'infrastructure/keycloak/gsm-casedesk-realm.json'), 'utf8').replaceAll('http://localhost:3000', WEB),
  );
  run('docker', ['run', '-d', '--name', containers[0], '-p', '127.0.0.1:5544:5432', '--tmpfs', '/var/lib/postgresql/data', '-e', 'POSTGRES_DB=casedesk_e2e', '-e', 'POSTGRES_USER=casedesk', '-e', 'POSTGRES_PASSWORD=casedesk', 'postgres:16-alpine']);
  run('docker', ['run', '-d', '--name', containers[1], '-p', '127.0.0.1:8180:8080', '-e', `KEYCLOAK_ADMIN_CLIENT_SECRET=${SECRET}`, '-v', `${realm}:/opt/keycloak/data/import:ro`, 'quay.io/keycloak/keycloak:26.1', 'start-dev', '--import-realm']);

  node('apps/api', 'node_modules/@nestjs/cli/bin/nest.js', ['build']);
  node('apps/web', 'node_modules/next/dist/bin/next', ['build', '--webpack'], { env: production });
  // Over TCP: during first-time setup Postgres only listens on its socket.
  await until('Postgres', () => Boolean(run('docker', ['exec', containers[0], 'pg_isready', '-h', '127.0.0.1', '-U', 'casedesk', '-d', 'casedesk_e2e'], { stdio: 'pipe' })));
  await until('Keycloak', answers(`${KEYCLOAK}/realms/gsm-casedesk`), 180);
  node('apps/api', 'node_modules/prisma/build/index.js', ['migrate', 'deploy']);
  const created = node('apps/api', 'apps/api/dist/cli/staff.js', ['bootstrap-admin', '--email', ADMIN.email, '--name', ADMIN.name]);
  const password = /Temporary password: (\S+)/.exec(created)[1];

  const children = [
    ['api', 'apps/api', [join(root, 'apps/api/dist/main.js')], env],
    ['web', 'apps/web', [join(root, 'node_modules/next/dist/bin/next'), 'start', '-p', '3300'], production],
  ].map(([name, dir, args, childEnv]) => {
    const log = openSync(join(out, `${name}.log`), 'w');
    return spawn(process.execPath, args, { cwd: join(root, dir), env: childEnv, stdio: ['ignore', log, log] });
  });
  const stop = () => {
    for (const child of children) child.kill();
    removeContainers();
    rmSync(realm, { recursive: true, force: true });
  };
  try {
    await until('The API', answers(`${API}/health`));
    await until('The web app', answers(WEB));
  } catch (error) {
    stop();
    throw error;
  }
  return { password, stop };
}
