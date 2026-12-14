# Google Drive storage

With Google Drive connected, every file that comes into CaseDesk (NRC photos, face captures, consent letters, anything a field agent or staff member sends) is stored in one Google account's Drive. Staff open files in CaseDesk exactly as before, and you can browse the same files in Drive.

## What it looks like in Drive

```
CaseDesk/
  Incoming/                      new files, for a few seconds until they are filed
  2026/
    12 December/
      GSM-000123 PIN reset/
        01 Field agent 2026-12-10 09.41 - IMG_2024.jpg
        02 Field agent 2026-12-10 09.42 - IMG_2025.jpg
        03 Staff 2026-12-10 09.50 - consent letter.pdf
      GSM-000124/                query type not chosen yet when its first file arrived
  Quarantine/                    files the virus scanner could not clear (CaseDesk never serves them)
  Retention archive/
    2027-03-10/
      GSM-000123/                files of tickets the retention job removed that day
  Audit log/
    2026/
      12 December/
        2026-12-10 10.00 audit log (42 events).jsonl
```

- **Months and times are Lusaka time.** Files are numbered in the order they arrived in the ticket and say who sent them.
- **Names never contain phone numbers, NRC numbers or customer names**, only ticket references, so the folder list itself leaks nothing.
- A ticket keeps one folder for good, even if its query type is set later.
- You can rename or move files in Drive: CaseDesk finds them by their Drive id. **If you delete a file in Drive, CaseDesk can no longer show it.**

## Retention archive
When the retention job removes a closed ticket (`RETENTION_TICKET_DAYS`), its files are **moved** to `Retention archive/<date>/<ticket reference>/` instead of being deleted, and the empty ticket folder is removed. Deleting them is up to you: delete the date folders you no longer need, then **empty Drive's bin**, or the files stay there for another 30 days. Until you do, the files are kept longer than the agreed retention period, so check the archive regularly (e.g. monthly).

`DRIVE_RETENTION_MODE=delete` makes the job delete the files permanently instead.

## Audit log copies
Every hour (`AUDIT_EXPORT_MINUTES`, default 60) CaseDesk writes the audit events recorded since the last copy to `Audit log/<year>/<month>/`. There is no file for an hour with no activity. Together the files hold the whole log:

- Each event carries its hash, which covers the event before it, so changing or removing an event breaks the chain from that point on. Each file starts where the previous one ended.
- CaseDesk keeps the SHA-256 of every file it uploaded, in a table that (like the audit log itself) cannot be edited or deleted, even from Supabase's table editor.
- The retention job never deletes an audit event from the database before it has been copied.

To check copies you downloaded (oldest first):
```powershell
npm run audit:verify -w apps/api -- --file "2026-12-10 10.00 audit log (42 events).jsonl" --file "2026-12-10 11.00 audit log (7 events).jsonl"
```
It checks every event, that the files follow on from each other, and, when it can reach the database, that each file is byte-for-byte what CaseDesk uploaded. If a copy fails, CaseDesk retries at the next interval and posts an alert to `ALERT_WEBHOOK_URL`.

## Setting it up (once, about 15 minutes)

### 1. A Google account for CaseDesk
Use an account made for this, not anyone's personal one, with **2-Step Verification on**: whoever can sign in to it can see every customer document. A free account has 15 GB, shared with its Gmail; Google One adds more.

### 2. An OAuth client in Google Cloud
Signed in as that account, at <https://console.cloud.google.com>:
1. Create a project, e.g. *CaseDesk*.
2. **APIs & Services → Library**: enable the **Google Drive API**.
3. **Google Auth Platform → Branding** (the OAuth consent screen): app name *CaseDesk*, your email as support and developer contact. **Audience:** External.
4. **Data Access → Add or remove scopes**: add `.../auth/drive.file` ("See, edit, create and delete only the specific Google Drive files you use with this app"). Nothing else.
5. **Audience → Publish app** (*In production*). **Do not skip this:** while an app is in *Testing*, Google expires its refresh tokens after 7 days and CaseDesk would stop storing files. `drive.file` does not need Google's verification.
6. **Clients → Create client → Desktop app**. Copy the **client ID** and **client secret**.

### 3. Connect
On your own computer, in this repository, put the two values in the root `.env`:
```
GOOGLE_DRIVE_CLIENT_ID=....apps.googleusercontent.com
GOOGLE_DRIVE_CLIENT_SECRET=...
```
then run:
```powershell
npm run drive:connect -w apps/api
```
Open the link it prints, sign in as the CaseDesk Google account, and allow access. Google may say the app isn't verified: choose **Advanced → Go to CaseDesk**. It's your own app. The command creates the `CaseDesk` folder and prints `GOOGLE_DRIVE_REFRESH_TOKEN=...`.

### 4. Give the API the three values
Set `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET` and `GOOGLE_DRIVE_REFRESH_TOKEN` on the API (Railway → api → Variables) and redeploy. The API log then says *Attachments are stored in Google Drive*. With Drive set, `S3_*` settings are not needed.

The refresh token is as sensitive as the account's password for those files: keep it only in Railway's variables (and your local `.env`, which is never committed). To revoke it: <https://myaccount.google.com/permissions> → CaseDesk → Remove access. Run `drive:connect` again for a new one.

| Setting | Default | |
| --- | --- | --- |
| `GOOGLE_DRIVE_ROOT_FOLDER` | `CaseDesk` | Name of the top folder in My Drive |
| `GOOGLE_DRIVE_ROOT_FOLDER_ID` | | Use this exact folder instead (it must have been created by CaseDesk) |
| `DRIVE_RETENTION_MODE` | `archive` | `delete` to delete retired files instead of archiving them |
| `AUDIT_EXPORT_MINUTES` | `60` | Minutes between audit log copies (5 or more) |

## Good to know
- **CaseDesk sees only its own files.** It asks for `drive.file`, which gives it access to the files and folders it created and nothing else in the account.
- **Drive is outside CaseDesk's controls.** CaseDesk records who opened each file and shows files only to staff who may see the ticket; Drive records neither. Share the `CaseDesk` folder with nobody, or only with the people MTN approves.
- **Where the data lives.** Google decides where Drive data is stored; a personal account cannot choose a country. Include this in what MTN approves (see [PRODUCTION.md](PRODUCTION.md)).
- Files are virus-scanned (when `CLAMAV_HOST` is set) **before** they reach Drive; infected files are never stored.
- Turn Drive on **before** real files arrive. Files already stored in an S3 bucket are not moved, and once Drive is on CaseDesk can no longer open them (the API warns at startup if `S3_BUCKET` is also set).
