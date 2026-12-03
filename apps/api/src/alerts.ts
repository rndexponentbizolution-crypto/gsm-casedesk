import { Logger } from '@nestjs/common';

const log = new Logger('Alerts');

/** "+260971234567" -> "…4567": chat tools shouldn't hold whole phone numbers. */
export const lastDigits = (phone: string) => `…${phone.slice(-4)}`;

/**
 * Posts an alert to ALERT_WEBHOOK_URL (a Slack, Mattermost or Google Chat incoming
 * webhook, or anything accepting {"text": "..."}). Off when unset. Never throws: an
 * alert that can't be delivered must not stop the work it reports on.
 */
export async function sendAlert(text: string): Promise<boolean> {
  const url = process.env.ALERT_WEBHOOK_URL?.trim();
  if (!url) return false;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return true;
  } catch (error) {
    log.warn(`Could not deliver an alert: ${(error as Error).message}`);
    return false;
  }
}
