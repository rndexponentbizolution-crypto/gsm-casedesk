/**
 * Error tracking (Sentry, or any Sentry-compatible service such as GlitchTip).
 * Off unless SENTRY_DSN is set. Imported by main.ts before anything else, as the
 * SDK requires, and after the environment is loaded.
 *
 * Nothing personal is sent: no request bodies, headers, cookies or query strings,
 * and phone numbers in error messages are masked.
 */
import * as Sentry from '@sentry/nestjs';

const dsn = process.env.SENTRY_DSN?.trim();

/** Masks anything that looks like a phone number (9+ digits, so dates survive). */
export const maskNumbers = (text: string) =>
  text.replace(/\+?\d[\d\s-]{7,}\d/g, (match) =>
    match.replace(/\D/g, '').length >= 9 ? '[number]' : match,
  );

export function scrubEvent<T extends Sentry.ErrorEvent>(event: T): T {
  if (event.request) {
    delete event.request.data;
    delete event.request.cookies;
    delete event.request.headers;
    delete event.request.query_string;
    if (event.request.url) event.request.url = maskNumbers(event.request.url);
  }
  delete event.user;
  if (event.message) event.message = maskNumbers(event.message);
  for (const exception of event.exception?.values ?? [])
    if (exception.value) exception.value = maskNumbers(exception.value);
  for (const crumb of event.breadcrumbs ?? [])
    if (crumb.message) crumb.message = maskNumbers(crumb.message);
  return event;
}

if (dsn)
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV,
    release: process.env.SENTRY_RELEASE || undefined,
    // Collect nothing about people or payloads; beforeSend scrubs what remains.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      queues: false,
    },
    // Performance tracing is off unless asked for.
    tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0) || 0,
    beforeSend: scrubEvent,
  });

export const errorTrackingEnabled = Boolean(dsn);

/**
 * Reports an error that was caught and handled (worker failures and the like), so
 * it still reaches error tracking. A no-op when SENTRY_DSN is not set.
 */
export function reportError(error: unknown, area: string) {
  if (!errorTrackingEnabled) return;
  Sentry.captureException(error, { tags: { area } });
}
