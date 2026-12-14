/**
 * `simulation` (default, SIMULATION_ENABLED unset or true): outbound messages are
 * recorded but never leave CaseDesk, and nothing comes in (there is no simulator).
 * `live`: outbound messages go to Meta's WhatsApp Cloud API through the outbox and
 * the signed Meta webhook is the only way in.
 */
import { emailSettings } from './email-settings';
import {
  driveRetentionMode,
  driveSettings,
  exportIntervalMinutes,
} from './google-drive';
import { retentionSettings } from './retention';

export type MessagingMode = 'simulation' | 'live';

export function messagingMode(
  env: NodeJS.ProcessEnv = process.env,
): MessagingMode {
  return env.SIMULATION_ENABLED?.trim().toLowerCase() === 'false'
    ? 'live'
    : 'simulation';
}

const LIVE_REQUIRED = [
  'META_APP_SECRET',
  'META_VERIFY_TOKEN',
  'META_ACCESS_TOKEN',
  'META_PHONE_NUMBER_ID',
] as const;

/**
 * Checks the environment once at startup. Throws on settings that would make the
 * deployment unsafe or broken; returns warnings for things worth fixing.
 */
export function validateConfig(env: NodeJS.ProcessEnv = process.env): {
  mode: MessagingMode;
  warnings: string[];
} {
  const problems: string[] = [];
  const warnings: string[] = [];
  const production = env.NODE_ENV === 'production';

  // Demo sign-in has been removed: Keycloak is the only way in, whatever this says.
  if (env.AUTH_MODE && env.AUTH_MODE.trim().toLowerCase() !== 'keycloak')
    warnings.push(
      `AUTH_MODE=${env.AUTH_MODE} is ignored: demo sign-in no longer exists and every request needs a Keycloak token. Remove the setting.`,
    );
  if (!env.KEYCLOAK_ADMIN_CLIENT_SECRET?.trim())
    warnings.push(
      'KEYCLOAK_ADMIN_CLIENT_SECRET is not set: staff accounts cannot be created or reset from CaseDesk.',
    );

  let drive = false;
  try {
    drive = Boolean(driveSettings(env));
    driveRetentionMode(env);
    exportIntervalMinutes(env);
  } catch (error) {
    problems.push((error as Error).message);
  }
  if (drive && env.S3_BUCKET?.trim())
    warnings.push(
      'Both Google Drive and S3_BUCKET are set: new attachments go to Google Drive. Files stored in the bucket earlier can no longer be opened.',
    );

  const mode = messagingMode(env);
  if (mode === 'live') {
    const missing: string[] = LIVE_REQUIRED.filter((key) => !env[key]?.trim());
    if (!drive && !env.S3_BUCKET?.trim())
      missing.push('Google Drive (GOOGLE_DRIVE_*) or S3_BUCKET');
    if (missing.length)
      problems.push(
        `SIMULATION_ENABLED=false (live WhatsApp) requires ${missing.join(', ')}.`,
      );
    if (!env.META_WABA_ID?.trim())
      warnings.push(
        'META_WABA_ID is not set: staff cannot send approved templates, so field agents who have not written in 24 hours cannot be reached.',
      );
  }

  try {
    const retention = retentionSettings(env);
    if (
      retention.tickets !== null &&
      retention.delivery !== null &&
      retention.delivery > retention.tickets
    )
      warnings.push(
        `RETENTION_DELIVERY_DAYS (${retention.delivery}) is longer than RETENTION_TICKET_DAYS (${retention.tickets}): copies of message text outlive their tickets.`,
      );
    if (
      retention.audit !== null &&
      retention.tickets !== null &&
      retention.audit < retention.tickets
    )
      warnings.push(
        `RETENTION_AUDIT_DAYS (${retention.audit}) is shorter than RETENTION_TICKET_DAYS (${retention.tickets}): kept tickets lose their history.`,
      );
  } catch (error) {
    problems.push((error as Error).message);
  }

  try {
    if (!emailSettings(env) && production)
      warnings.push(
        'EMAIL_ENABLED is not true: CaseDesk does not email the back office about escalations.',
      );
  } catch (error) {
    problems.push((error as Error).message);
  }

  const alertUrl = env.ALERT_WEBHOOK_URL?.trim();
  if (alertUrl && !URL.canParse(alertUrl))
    problems.push('ALERT_WEBHOOK_URL is not a valid URL.');
  else if (alertUrl && production && !alertUrl.startsWith('https://'))
    warnings.push('ALERT_WEBHOOK_URL is not https.');

  if (production && !alertUrl)
    warnings.push(
      'ALERT_WEBHOOK_URL is not set: SLA, delivery and security alerts only appear in CaseDesk, not in chat.',
    );

  if (production) {
    if (!env.WEB_ORIGIN?.trim())
      warnings.push(
        'WEB_ORIGIN is not set; CORS only allows http://localhost:3000.',
      );
    if (!env.CLAMAV_HOST?.trim() && mode === 'live')
      warnings.push(
        'CLAMAV_HOST is not set; attachments are stored unscanned (scanStatus NOT_SCANNED).',
      );
    if (env.S3_ACCESS_KEY === 'casedesk' || env.S3_SECRET_KEY === 'change-me')
      problems.push(
        'S3_ACCESS_KEY / S3_SECRET_KEY still use the development defaults.',
      );
  }

  if (problems.length)
    throw new Error(`Invalid configuration:\n- ${problems.join('\n- ')}`);
  return { mode, warnings };
}
