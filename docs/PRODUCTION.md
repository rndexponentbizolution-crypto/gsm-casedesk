# Production go-live runbook

What has to be true before GSM CaseDesk handles real field agents and customer data, in the order to do it. Items marked **(you)** need an account, a contract, a decision or an approval; everything else is already built and tested.

> **Gate:** per [SECURITY.md](../SECURITY.md), no live customer data until MTN's security, privacy and compliance stakeholders have approved the deployment. Start that conversation first; it takes longest.

## 1. Decisions (you)
- **Hosting region and providers.** The hosted setup is Vercel (web), Railway (API, Keycloak), Supabase (database) and Google Drive (attachments, audit log copies): [HOSTED.md](HOSTED.md). Confirm with MTN where customer data (database, attachments, backups, logs) may live, and pick providers and regions accordingly. A personal Google account cannot choose where Drive data is stored.
- **Retention periods** for closed tickets (with their messages and attachments) and for audit events. CaseDesk keeps everything until the `RETENTION_*` settings in step 4 are set.
- **Who administers** Keycloak, the database, storage and the Meta app.

## 2. Infrastructure (you)
| Service | Requirement | CaseDesk setting |
| --- | --- | --- |
| PostgreSQL 16+ | Managed, private network, TLS, **daily backups with point-in-time restore**, restore tested | `DATABASE_URL` (add `?sslmode=require`) |
| Google Drive **or** object storage | Drive: [GOOGLE_DRIVE.md](GOOGLE_DRIVE.md) (`GOOGLE_DRIVE_*`). Otherwise an S3 API: private bucket, encryption at rest, versioning on, lifecycle rule for the retention period, credentials limited to this bucket | `S3_ENDPOINT` (omit for AWS), `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_FORCE_PATH_STYLE=false` for AWS, `S3_SSE=AES256` if the provider needs the header |
| ClamAV (clamd) | Reachable only from the API, e.g. the `clamav/clamav` image as a private service | `CLAMAV_HOST`, `CLAMAV_PORT` |
| Keycloak 26 | `start` (not `start-dev`) with its own PostgreSQL, TLS, a fixed hostname | see step 3 |

Without `CLAMAV_HOST`, attachments are stored and served as `NOT_SCANNED` and the API logs a warning at startup.

## 3. Sign-in (Keycloak)
1. Import [`infrastructure/keycloak-production/gsm-casedesk-realm.json`](../infrastructure/keycloak-production/gsm-casedesk-realm.json) with `CASEDESK_WEB_URL` set to the web app's public URL (no trailing slash), e.g. `CASEDESK_WEB_URL=https://casedesk.example.com kc.sh start --import-realm`. It has no users and enforces:
   - HTTPS everywhere; authenticator-app MFA set up at first sign-in
   - passwords of 12+ characters, not the username/email, not one of the last 5
   - lockout after 5 failures (growing wait, up to 15 minutes)
   - sign-in and admin events kept 90 days
1. Import with `KEYCLOAK_ADMIN_CLIENT_SECRET` set too (a long random value; the API gets the same one). Without it the realm's account-management client would have no usable secret.
2. **(you)** Create the first administrator from the API container: `node dist/cli/staff.js bootstrap-admin --email you@mtn.example --name "Your Name"`. It prints a one-time password, and works only while no administrator exists.
3. Everyone else is added in CaseDesk under **Staff & access**: it creates their Keycloak sign-in, shows a one-time password to hand over privately, and sets their role and individual permissions. Deactivating someone disables their sign-in immediately. Every change is audited.

## 4. API environment
Required: `NODE_ENV=production`, `DATABASE_URL`, `KEYCLOAK_URL`, `KEYCLOAK_REALM`, `KEYCLOAK_AUDIENCE`, `KEYCLOAK_ADMIN_CLIENT_SECRET`, `WEB_ORIGIN` (the web URL, for CORS), the `GOOGLE_DRIVE_*` settings (or `S3_*`), `CLAMAV_HOST`.
Live WhatsApp additionally: `SIMULATION_ENABLED=false`, `META_APP_SECRET`, `META_VERIFY_TOKEN`, `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`, `META_GRAPH_VERSION`, and `META_WABA_ID` (the WhatsApp Business Account id, for message templates; the API starts without it but warns).
Optional: `KEYCLOAK_ISSUER` (if the API reaches Keycloak on a different URL than browsers), `RATE_LIMIT_PER_MINUTE` (default 300 per client IP), `TRUST_PROXY` (default 1 hop in production), `SWAGGER_ENABLED=true` (API docs are off in production by default), `WORKERS_ENABLED=false` (to run an API instance that serves requests but does not send/process messages, hand out waiting tickets or run the retention job).

Allowlist: `UNREGISTERED_BLOCK_AFTER` (default 3 messages before an unknown number is blocked), `DEFAULT_COUNTRY_CODE` (default `260`: CSV numbers starting with 0 get it; set it empty to refuse local numbers). Alerts: `ALERT_WEBHOOK_URL` (a Slack, Mattermost or Google Chat incoming webhook) receives every alert in step 7; field agent numbers never appear in full, but staff names and ticket references do. Source maps for browser errors: build the web image with `SENTRY_ORG` and `SENTRY_PROJECT` build args and `--secret id=sentry_auth_token,env=SENTRY_AUTH_TOKEN`. Error tracking: `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `SENTRY_TRACES_SAMPLE_RATE` (default 0, no performance tracing).

Escalation email: `EMAIL_ENABLED=true`, `SMTP_USER`, `SMTP_PASSWORD`; optional `SMTP_HOST` (default Gmail), `SMTP_PORT` (default 465), `EMAIL_FROM`, `ESCALATION_EMAIL_TO` (default the GSM back office address). For Gmail: use an account made for this, turn on 2-Step Verification, create an app password, and put it in the platform's secret store. Then send yourself a test: `node dist/cli/email-test.js --to you@example.com`. When staff send an escalation response, CaseDesk emails the reference, reason, deadline, needed documents, field agent name and store, the last 4 digits of numbers, and a link. It never sends files or NRC numbers. Failed emails are retried for about 45 minutes, then shown under **Operations**. An email interrupted mid-send can arrive twice. Changing a ticket's status to Escalated by hand sends nothing.

Retention, in days; unset keeps everything. The API applies them once a day (and a minute after starting):
- `RETENTION_TICKET_DAYS`: CLOSED tickets are deleted this long after closing, with their messages, attachments and stored files, assignments and status history. With Google Drive, the files are moved to its `Retention archive` folder for a person to delete (or deleted, with `DRIVE_RETENTION_MODE=delete`). Tickets with a message still in the outbox (pending, failed or unconfirmed) wait until that is settled, and the ticket holding the highest reference is kept so numbers are never reused. Each batch is recorded in the audit log by reference. A ticket's audit events are kept (they follow `RETENTION_AUDIT_DAYS`).
- `RETENTION_DELIVERY_DAYS`: raw WhatsApp traffic, i.e. processed/ignored inbound webhook events and sent/dismissed outbox entries, which hold copies of message text. Defaults to `RETENTION_TICKET_DAYS`.
- `RETENTION_AUDIT_DAYS`: the oldest audit events. A checkpoint keeps the hash chain verifiable, and the deletion itself is an audit event. With Google Drive, an event is only deleted once it has been copied there. Set it at least as long as the ticket period (the API warns otherwise).

Preview before enabling: `node dist/cli/retention.js --dry-run` in the API container (`npm run retention -- --dry-run` locally) prints what would be deleted. Without the flag it runs one pass immediately. Set the bucket's lifecycle rule a little longer than `RETENTION_TICKET_DAYS` as a backstop for any file the job could not delete.

The API **refuses to start** with unsafe settings: live WhatsApp without the Meta credentials or a bucket, or the development storage keys in production. Fix what the error lists.

The container runs `prisma migrate deploy` before starting, so deploys apply migrations automatically. Several API instances can run at once; message workers coordinate through the database.

## 5. Web environment (build time)
`NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_KEYCLOAK_URL`, `NEXT_PUBLIC_KEYCLOAK_REALM`, `NEXT_PUBLIC_KEYCLOAK_CLIENT_ID`, and optionally `NEXT_PUBLIC_SENTRY_DSN` / `NEXT_PUBLIC_SENTRY_ENVIRONMENT` for browser error tracking. These are compiled into the bundle: change them, then redeploy. There is no demo sign-in: until a hosted Keycloak exists, the hosted app cannot be signed into.

## 6. Meta WhatsApp Cloud API (you)
1. Meta Business verification; a WhatsApp Business Account with the support phone number registered.
2. A **System User** access token with `whatsapp_business_messaging` (and `whatsapp_business_management`), not a temporary user token.
3. In the Meta app: Webhooks → callback URL `https://<api-host>/webhooks/whatsapp`, verify token = `META_VERIFY_TOKEN`, subscribe to the **messages** field. Meta checks the URL immediately, so deploy the API with the Meta settings first.
4. **Message templates.** In WhatsApp Manager, create the templates staff need for reaching a field agent who has gone quiet (e.g. a case follow-up asking them to reply) and submit them for approval. Set `META_WABA_ID` to the WhatsApp Business Account id; the System User token needs `whatsapp_business_management` to read templates. Approved templates appear in CaseDesk within 5 minutes.
5. Set `SIMULATION_ENABLED=false` and redeploy. `/health` reports `"mode": "live"`.

How it behaves live:
- Incoming messages are stored first and processed by a worker; Meta's re-deliveries are de-duplicated.
- **The allowlist.** Only active field agents (under **Field agents**) can use the line. Administrators add them one by one or upload a CSV of numbers (**Import CSV**: preview first; optionally deactivate everyone not in the file). Anyone else gets a reply asking them to stop and saying they won't be attended to; nothing they send is downloaded or turned into a ticket. At their 3rd message (`UNREGISTERED_BLOCK_AFTER`) they get a final notice and are blocked through Meta's block API, so their messages stop arriving, and are reported: an audit event, a red count on **Field agents** in the menu, and an entry under "Numbers not on the allowlist" for an administrator to acknowledge. Adding a blocked number to the allowlist, or pressing Unblock, lifts the Meta block. Meta has no API for reporting a number to WhatsApp itself; if a number is abusive, an administrator can also report it from the WhatsApp Business app or WhatsApp Manager. A deactivated field agent is treated like any unknown number.
- Outgoing messages (bot and staff) go through an outbox: retried with backoff (5 s doubling to 10 min, 6 attempts) on temporary errors, failed immediately on permanent ones.
- A send interrupted mid-request is marked **Unconfirmed** rather than re-sent, because it may already have arrived.
- Supervisors see all of this under **Operations** (and a banner on the dashboard), with Retry and Dismiss.

- **The 24-hour window.** WhatsApp only accepts free-form messages (text and files) within 24 hours of the field agent's last message. After that, the conversation's reply box is replaced by the approved templates: staff pick one, fill its variables, check the preview and send it. Once the agent replies, the window reopens. The API also refuses free-form sends outside the window, so they never reach Meta and fail. Media headers (staff attach the file when sending), header variables and link-button variables are supported; templates with other button types (copy code, catalogue, flow...) are listed but can't be sent from CaseDesk.

## 7. Monitoring and operations
- **Uptime:** alert on `GET /health` (returns `"status": "degraded"` when the database is unreachable).
- **Alerts:** set `ALERT_WEBHOOK_URL`. CaseDesk posts once about each: a ticket close to missing its SLA (last 20%, at least 2 minutes and at most 4 hours before) and one that has missed it; a ticket nobody has taken for a minute; a WhatsApp message that failed or may not have arrived; messages backing up for 5 minutes; escalation emails not going out; Meta refusing or not answering CaseDesk (checked every 5 minutes), and when it recovers; an altered audit trail; a blocked number. Alerts are kept for 30 days under **Operations** whether or not chat is set up, and are retried for an hour if chat is down. CaseDesk can't report that it is itself down: keep the uptime check above.
- **Audit integrity:** checked automatically once a day. To run it by hand: `npm run audit:verify` (container: `node dist/cli/audit-verify.js`); it exits 1 if any audit event was altered or removed. Supervisors can also call `GET /api/audit/verify`.
- **Failed/stuck messages:** the Operations page, and the alerts above.
- **Logs:** ship API and Keycloak logs to the log service MTN approves.
- **Error tracking:** **(you)** create a project in Sentry, or a Sentry-compatible service MTN approves (self-hosted Sentry or GlitchTip keep the data in-house; Sentry's EU region is another option). Set `SENTRY_DSN` (and optionally `SENTRY_ENVIRONMENT`) on the API, and `NEXT_PUBLIC_SENTRY_DSN` as a web build argument. The API reports unexpected request errors (not 4xx) and worker failures (message processing, delivery give-ups, retention, Meta blocks); the web app reports crashes in the browser. No request bodies, headers, cookies or user details are sent, and phone numbers in error messages are masked. The API logs "Error tracking: on" at startup; trigger a test by stopping the database briefly and checking an event arrives.
- **Backups:** monthly restore drill of the database and a sample of attachments.

## 8. Security checklist (you)
- [ ] MTN security/privacy/compliance approval recorded (ACCEPTANCE_CHECKLIST.md)
- [ ] Penetration test of the deployed system, findings fixed
- [ ] Pilot completed and approved ([PILOT.md](PILOT.md))
- [ ] 2FA on every admin account: GitHub, Vercel, Render (or replacements), Meta Business, the cloud/database/storage consoles, Keycloak admin
- [ ] Secrets only in the platforms' secret stores; development values nowhere (generate fresh ones; never reuse the local `.env`)
- [ ] Keycloak admin console reachable only from the admin network, with its own strong password
- [ ] Data retention periods agreed and configured (`RETENTION_*` settings, previewed with `--dry-run`, plus the bucket lifecycle rule)
- [ ] Escalation email account and content approved (staff and field agent names leave CaseDesk; a business mail account rather than a personal one)
- [ ] Error tracking provider approved (where its data lives) and `SENTRY_DSN` / `NEXT_PUBLIC_SENTRY_DSN` set; a test error seen arriving
- [ ] Field agent allowlist imported and checked before go-live (anyone missing will be warned and blocked after 3 messages)

## 9. Rolling back
- **Sign-in problems:** fix Keycloak. Locked out of CaseDesk with no administrator left? `node dist/cli/staff.js reactivate --keycloak-id <id>` restores one.
- **WhatsApp problems:** set `SIMULATION_ENABLED=true` and redeploy to stop all sending. Messages already queued stay in the outbox and resume when live mode returns; check Operations afterwards.
- **Bad deploy:** redeploy the previous image. Migrations only add columns, tables and indexes (and drop the audit-to-ticket foreign key), so the previous version still runs against the newer schema.
- **Retention deleted too much:** deleted data comes back only from a database backup (point-in-time restore) and bucket versioning. Remove or raise the `RETENTION_*` settings first, so the next daily pass does not repeat it.

## End-to-end tests

`npm run test:e2e` (needs Docker and Chrome) builds and starts the whole platform with throwaway Postgres and Keycloak containers on its own ports, then drives it in a browser: first sign-in with an authenticator, staff and field agent setup, a PIN reset, simultaneous edits, closing and searching cases, and an authenticator reset. It reads no real settings, but it replaces `apps/web/.next` with a test build, so run `npm run build` again before starting the web app from that folder. Logs, screenshots and traces go to `e2e/.output`. CI runs it on every push.
