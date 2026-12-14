/**
 * Sends one test email with the configured account, to check the SMTP settings.
 * It contains no case data.
 *
 *   npm run email:test -- --to you@example.com
 */
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { loadEnv } from '../load-env';
import { Mailer } from '../email';
import { emailSettings } from '../email-settings';

// src/cli and dist/cli are both two levels below apps/api.
loadEnv(resolve(__dirname, '..', '..'));

async function main() {
  const at = process.argv.indexOf('--to');
  const to = at > 0 ? process.argv[at + 1] : undefined;
  if (!to) throw new Error('Usage: npm run email:test -- --to you@example.com');
  const settings = emailSettings();
  if (!settings) throw new Error('Email is off: set EMAIL_ENABLED=true first.');
  await new Mailer().send({
    id: randomUUID(),
    to,
    subject: 'CaseDesk test email',
    body: 'CaseDesk can send email. No action is needed.',
  });
  console.log(`Sent to ${to} through ${settings.host}:${settings.port}.`);
  console.log(`Escalations will go to ${settings.to}.`);
}

main().catch((error: Error & { code?: string }) => {
  console.error(error.message);
  if (error.code === 'EAUTH')
    console.error(
      'The mail server refused the sign-in. For Gmail, SMTP_PASSWORD must be an app password (the account needs 2-Step Verification), not the normal password.',
    );
  process.exit(1);
});
