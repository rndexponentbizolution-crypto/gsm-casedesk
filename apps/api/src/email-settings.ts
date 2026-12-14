import { GSM_BACKOFFICE_EMAIL } from './query-types';

export interface EmailSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
  to: string;
}

/**
 * Email settings, or null when email is off (EMAIL_ENABLED is not "true"). Throws,
 * naming what is missing, when it is on but can't work.
 */
export function emailSettings(
  env: NodeJS.ProcessEnv = process.env,
): EmailSettings | null {
  if (env.EMAIL_ENABLED?.trim().toLowerCase() !== 'true') return null;
  const host = env.SMTP_HOST?.trim() || 'smtp.gmail.com';
  const user = env.SMTP_USER?.trim() ?? '';
  let password = env.SMTP_PASSWORD?.trim() ?? '';
  // Google shows app passwords in groups of four; the spaces are not part of them.
  if (host === 'smtp.gmail.com') password = password.replace(/\s+/g, '');
  const missing = [
    ...(user ? [] : ['SMTP_USER']),
    ...(password ? [] : ['SMTP_PASSWORD']),
  ];
  if (missing.length)
    throw new Error(`EMAIL_ENABLED=true requires ${missing.join(', ')}.`);
  const port = Number(env.SMTP_PORT?.trim() || 465);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('SMTP_PORT must be a port number.');
  return {
    host,
    port,
    user,
    password,
    from: env.EMAIL_FROM?.trim() || `GSM CaseDesk <${user}>`,
    to: env.ESCALATION_EMAIL_TO?.trim() || GSM_BACKOFFICE_EMAIL,
  };
}

export const emailEnabled = () => emailSettings() !== null;
