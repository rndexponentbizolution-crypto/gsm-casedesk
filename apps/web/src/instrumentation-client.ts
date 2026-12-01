// Error tracking in the browser (Sentry or a Sentry-compatible service). Off unless
// NEXT_PUBLIC_SENTRY_DSN is set at build time. Nothing personal is sent: no user,
// cookies, headers, bodies or query strings, and phone numbers are masked.
import * as Sentry from "@sentry/nextjs";

const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN?.trim();
const mask = (text: string) => text.replace(/\+?\d[\d\s-]{7,}\d/g, (match) => (match.replace(/\D/g, "").length >= 9 ? "[number]" : match));

if (dsn) {
  try {
    Sentry.init({
      dsn,
      environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT || process.env.NODE_ENV,
      tracesSampleRate: 0,
      dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
      beforeSend(event) {
        delete event.user;
        if (event.request) {
          delete event.request.headers;
          delete event.request.cookies;
          delete event.request.query_string;
          if (event.request.url) event.request.url = mask(event.request.url);
        }
        if (event.message) event.message = mask(event.message);
        for (const exception of event.exception?.values ?? []) if (exception.value) exception.value = mask(exception.value);
        for (const crumb of event.breadcrumbs ?? []) if (crumb.message) crumb.message = mask(crumb.message);
        return event;
      },
    });
  } catch {
    // Monitoring must never stop the app from starting.
  }
}

export const onRouterTransitionStart = dsn ? Sentry.captureRouterTransitionStart : undefined;
