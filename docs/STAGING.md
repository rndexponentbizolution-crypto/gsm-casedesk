# Staging

The whole platform on one Linux server: web, API, Keycloak, PostgreSQL, storage, virus scanning, HTTPS and daily backups (`deploy/staging`). It is for testing, the pilot rehearsal and the penetration test.

> **No real customer data** on staging (see [SECURITY.md](../SECURITY.md)). Use made-up names, numbers and documents, and Meta's test number.

## What you need
- A Linux server (Ubuntu 24.04 or similar): **4 vCPU, 8 GB memory, 60 GB disk**, in a country MTN accepts.
- Firewall: 80 and 443 open to everyone; 22 only to your administrators; nothing else.
- A domain with three DNS `A` records pointing at the server: `app.`, `api.` and `auth.`, e.g. `app.staging.example.com`.
- Docker Engine with the Compose plugin, git and Node.js 20+ (Node is only used by the setup step).

## First deployment
On the server, as a user allowed to use Docker:

```sh
git clone <repository> casedesk && cd casedesk && git checkout <branch>
node deploy/staging/setup.mjs staging.example.com   # creates deploy/staging/.env with random secrets
sh deploy/staging/deploy.sh
cd deploy/staging
docker compose exec api node dist/cli/staff.js bootstrap-admin --email you@example.com --name "Your Name"
```

The last command prints your one-time password. Open `https://app.staging.example.com` and sign in. Virus signatures take a minute or two to load; until then uploads are refused.

## Updating
`git pull && sh deploy/staging/deploy.sh`. It builds, backs up both databases, starts the new version (migrations included) and waits for the API to report healthy. Web and API always change together.

## Connecting WhatsApp (Meta test number)
Until then staging is in simulation: nothing is sent and nothing comes in. In `deploy/staging/.env` set `META_APP_SECRET`, `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID` and `META_WABA_ID`, then `SIMULATION_ENABLED=false`, and run `docker compose up -d` in `deploy/staging`. In the Meta app, set the webhook to `https://api.<domain>/webhooks/whatsapp` with the `META_VERIFY_TOKEN` from that file, subscribed to **messages**. Meta's test number only reaches the phone numbers you list there.

## Email and alerts
`EMAIL_ENABLED=true`, `SMTP_USER`, `SMTP_PASSWORD` and `ESCALATION_EMAIL_TO`. Left empty, `ESCALATION_EMAIL_TO` is an address that cannot exist, so staging never emails the real back office. Alerts: `ALERT_WEBHOOK_URL`.

## Backups
Both databases, at start and then every 24 hours, kept 14 days in `deploy/staging/backups`. They are on the same server: copy them elsewhere if you would miss them. Attachments (MinIO) and `.env` are not included.

```sh
cd deploy/staging
docker compose run --rm backup once
docker compose stop api keycloak
docker compose run --rm backup restore casedesk-<time>.dump
docker compose run --rm backup restore keycloak-<time>.dump
docker compose up -d
```

## Administration
- Keycloak's console is not on the internet. `ssh -L 8080:localhost:8080 <server>`, then http://localhost:8080/admin (user `keycloak-admin`, password `KC_BOOTSTRAP_ADMIN_PASSWORD` in `.env`).
- Logs: `docker compose logs -f api`. Outside monitoring: `https://api.<domain>/health`.
- Secrets live only in `deploy/staging/.env` (readable by its owner). Changing `POSTGRES_PASSWORD` or `KEYCLOAK_DB_PASSWORD` there does not change them in an existing database.

## For penetration testers
Public: `app.` (web), `api.` (API and Meta webhook) and `auth.` (Keycloak sign-in for one realm; admin paths return 404). Give testers accounts in each role. The API limits each address to 300 requests a minute and Keycloak locks accounts after 5 failures, so agree a window and whether to relax these.

## Rehearsing on a workstation
`node deploy/staging/setup.mjs casedesk.test`, then in `deploy/staging`: `docker compose -f compose.yml -f compose.rehearsal.yml up -d --build`. It uses a private certificate authority and only publishes port 443 on localhost; the browser must resolve `*.casedesk.test` to 127.0.0.1.
