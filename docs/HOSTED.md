# Hosted deployment: Vercel, Railway, Supabase, Google Drive

| Part | Where | Why there |
| --- | --- | --- |
| Web app (Next.js) | **Vercel** | Static pages and a CDN |
| API (NestJS) | **Railway** | It must run all the time: it assigns waiting tickets every 10 seconds, delivers WhatsApp messages, processes incoming ones, sends escalation emails and SLA alerts, files documents in Drive and copies the audit log. Vercel stops servers between requests, which would silently stop all of that. |
| Sign-in (Keycloak) | **Railway** | Authenticator-app 2FA, staff accounts, instant deactivation |
| Database | **Supabase** (PostgreSQL) | CaseDesk's tables, plus Keycloak's in their own schema |
| Files and audit log copies | **Google Drive** | See [GOOGLE_DRIVE.md](GOOGLE_DRIVE.md) |

> **Before real customers:** this is a working platform, not yet an approved one. [PRODUCTION.md](PRODUCTION.md) and [PILOT.md](PILOT.md) still apply: MTN must approve where the data lives (Supabase's region, Google Drive, Railway, Vercel) and the penetration test must pass. Until then, use it with made-up data and WhatsApp in simulation.

Do the steps in this order: each needs an address from the one before. Keep a note of every value marked ✱. Make long random secrets with:
```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

## 1. Supabase (database)
1. <https://supabase.com> → **New project**. Pick the **region MTN approves**, and a strong database password ✱.
2. **Project Settings → Data API**: turn the Data API **off** (or remove `public` from the exposed schemas). CaseDesk does not use it. Its tables have row level security switched on anyway, so the API's keys could read nothing, but it is one less door.
3. **SQL Editor**, run once: `create schema keycloak;`
4. **Connect** (top bar) → **Session pooler** (works over IPv4, which Railway needs). Note:
   - host ✱, e.g. `aws-0-eu-west-1.pooler.supabase.com`
   - user ✱, e.g. `postgres.abcdefghijklmnop`
5. Backups: the free plan has none you can restore from. For real data use **Pro** (daily backups) and consider point-in-time recovery, then **test a restore** (PILOT.md requires it).

The free plan pauses a project after a week with no activity; the API's workers keep it active.

## 2. Vercel (web app): get its address first
1. <https://vercel.com> → **Add New → Project** → import the GitHub repository.
2. **Root Directory:** `apps/web`. The framework is detected as Next.js; leave build and install settings as they are.
3. Deploy once now, just to get the production address ✱, e.g. `https://casedesk.vercel.app` (or add your own domain under **Settings → Domains**). Sign-in won't work yet.

Vercel's free Hobby plan is for non-commercial use; a business deployment needs **Pro**.

## 3. Railway: Keycloak (sign-in)
1. <https://railway.com> → **New Project → Deploy from GitHub repo** → this repository. Rename the service **keycloak**.
2. **Settings → Config-as-code → Railway config file:** `deploy/railway/keycloak.json`.
3. **Settings → Networking → Generate Domain**, target port **8080**. Its address is the Keycloak URL ✱, e.g. `https://keycloak-production-1234.up.railway.app`.
4. **Variables:**
   ```
   KC_DB_URL=jdbc:postgresql://<pooler host>:5432/postgres?sslmode=require
   KC_DB_USERNAME=<pooler user>
   KC_DB_PASSWORD=<Supabase database password>
   KC_DB_SCHEMA=keycloak
   KC_HOSTNAME=<Keycloak URL>
   KC_BOOTSTRAP_ADMIN_USERNAME=keycloak-admin
   KC_BOOTSTRAP_ADMIN_PASSWORD=<long random secret> ✱
   KEYCLOAK_ADMIN_CLIENT_SECRET=<long random secret> ✱
   CASEDESK_WEB_URL=<Vercel address, no trailing slash>
   PORT=8080
   ```
5. Deploy. The first start creates Keycloak's tables and imports the CaseDesk realm, which takes a few minutes. `<Keycloak URL>/realms/gsm-casedesk` then shows some JSON.

The realm is imported **once**. To change the web address later, edit the `gsm-casedesk-web` client in the Keycloak admin console (`<Keycloak URL>/admin`, user `keycloak-admin`): Valid redirect URIs, Web origins and post-logout redirect URIs. The admin console is reachable from the internet. Its password is the bootstrap one above, so keep it long and private, and create a named admin with 2FA in the `master` realm for day-to-day use.

## 4. Railway: the API
1. In the same Railway project: **New → GitHub Repo** → this repository again. Rename it **api**.
2. **Railway config file:** `deploy/railway/api.json`.
3. **Generate Domain** (Railway picks the port). Its address is the API URL ✱.
4. **Variables:**
   ```
   NODE_ENV=production
   DATABASE_URL=postgresql://<pooler user>:<database password>@<pooler host>:5432/postgres?sslmode=require&connection_limit=5
   WEB_ORIGIN=<Vercel address>
   KEYCLOAK_URL=<Keycloak URL>
   KEYCLOAK_REALM=gsm-casedesk
   KEYCLOAK_AUDIENCE=gsm-casedesk-api
   KEYCLOAK_ADMIN_CLIENT_SECRET=<same as Keycloak's>
   SIMULATION_ENABLED=true
   ```
   If the database password has characters like `@`, `:` or `/`, URL-encode them in `DATABASE_URL`.
5. Deploy. The API applies database migrations itself, then starts; `<API URL>/health` shows `"status":"ok"`.
6. Make sure **serverless / app sleeping is off** for this service: the workers must keep running.

Optional, recommended before live use: virus scanning. **New → Docker Image** `clamav/clamav:1.4`, name it **clamav**, no public domain; on the API set `CLAMAV_HOST=clamav.railway.internal`. The API log should then not warn about `CLAMAV_HOST`; test it with the EICAR file (PILOT.md, rehearsal step 11).

## 5. Vercel again: point the web app at the API
**Settings → Environment Variables** (Production):
```
NEXT_PUBLIC_API_URL=<API URL>
NEXT_PUBLIC_KEYCLOAK_URL=<Keycloak URL>
NEXT_PUBLIC_KEYCLOAK_REALM=gsm-casedesk
NEXT_PUBLIC_KEYCLOAK_CLIENT_ID=gsm-casedesk-web
```
Then **Deployments → Redeploy**: these are compiled into the app, so changing them always needs a redeploy. Only the production address can sign in. Preview deployments get other addresses, which Keycloak does not accept.

## 6. The first administrator
Install the Railway CLI, then from this repository:
```powershell
railway link             # choose the project and the api service
railway ssh              # a shell inside the running API
node dist/cli/staff.js bootstrap-admin --email you@example.com --name "Your Name"
```
It prints a one-time password, once. Sign in at the Vercel address: you choose your own password and set up an authenticator app. Everyone else is added in CaseDesk under **Staff & access**.

## 7. Google Drive
Follow [GOOGLE_DRIVE.md](GOOGLE_DRIVE.md), then add the three `GOOGLE_DRIVE_*` variables to the **api** service. Check: send a file in a test ticket; within about 15 seconds it appears in `CaseDesk/<year>/<month>/<ticket>/`, and the first audit log copy arrives within the hour.

## 8. The rest of the API settings
Each is described in [PRODUCTION.md §4](PRODUCTION.md#4-api-environment) and `.env.example`:
- **Escalation email:** `EMAIL_ENABLED=true`, `SMTP_USER`, `SMTP_PASSWORD`, `ESCALATION_EMAIL_TO`
- **Alerts:** `ALERT_WEBHOOK_URL`
- **Error tracking:** `SENTRY_DSN` (and `NEXT_PUBLIC_SENTRY_DSN` on Vercel)
- **Retention:** `RETENTION_TICKET_DAYS`, `RETENTION_AUDIT_DAYS`, once MTN agrees the periods

## 9. WhatsApp
Follow [PRODUCTION.md §6](PRODUCTION.md#6-meta-whatsapp-cloud-api-you). The webhook callback URL is `<API URL>/webhooks/whatsapp`. Add the `META_*` variables to the **api** service, deploy, register the webhook in Meta, then set `SIMULATION_ENABLED=false`. `/health` then shows `"mode":"live"`.

## Updating
Push to the branch Railway and Vercel watch (`main` by default) and both redeploy by themselves; the API applies new migrations as it starts. To roll back, redeploy the previous deployment in each dashboard. A migration that already ran stays applied: see [PRODUCTION.md §9](PRODUCTION.md#9-rolling-back).
