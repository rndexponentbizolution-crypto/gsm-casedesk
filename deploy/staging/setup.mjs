// Creates deploy/staging/.env with random secrets (once; never overwritten).
//   node deploy/staging/setup.mjs staging.example.com
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = join(dirname(fileURLToPath(import.meta.url)), '.env');
const domain = (process.argv[2] ?? '').toLowerCase();
if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(domain)) {
  console.error('Usage: node deploy/staging/setup.mjs <domain>, e.g. staging.example.com');
  process.exit(1);
}
if (existsSync(file)) {
  console.error('deploy/staging/.env already exists; nothing changed.');
  process.exit(1);
}
const secret = () => randomBytes(24).toString('base64url');
writeFileSync(
  file,
  `# Staging only. Never reuse these values elsewhere, and never commit this file.
DOMAIN=${domain}
POSTGRES_PASSWORD=${secret()}
KEYCLOAK_DB_PASSWORD=${secret()}
KC_BOOTSTRAP_ADMIN_PASSWORD=${secret()}
KEYCLOAK_ADMIN_CLIENT_SECRET=${secret()}
S3_SECRET_KEY=${secret()}

# WhatsApp: use Meta's TEST number here. Live (false) needs every META_ value.
SIMULATION_ENABLED=true
META_APP_SECRET=
META_VERIFY_TOKEN=${secret()}
META_ACCESS_TOKEN=
META_PHONE_NUMBER_ID=
META_WABA_ID=

# Escalation email: set ESCALATION_EMAIL_TO to your own address, not the real back office.
EMAIL_ENABLED=false
SMTP_USER=
SMTP_PASSWORD=
ESCALATION_EMAIL_TO=

ALERT_WEBHOOK_URL=
SENTRY_DSN=
NEXT_PUBLIC_SENTRY_DSN=
RETENTION_TICKET_DAYS=
RETENTION_AUDIT_DAYS=
`,
  { mode: 0o600 },
);
console.log(`Created deploy/staging/.env for app., api. and auth.${domain}`);
