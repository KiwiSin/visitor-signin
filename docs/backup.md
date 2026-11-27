# Backups, restore and moving servers

Everything is in the Host console › **Backups** (Host Admins only).

## What a backup contains

A whole-site backup is one file, `vsi-backup-YYYY-MM-DD-HHMMSS.tgz` (or `.tgz.enc` when a passphrase is set):

- a consistent snapshot of the whole database (`pg_dump`): every business, admin, staff member, visit, tablet, roll call and setting
- every uploaded file: logos, photos, signatures
- `manifest.json`: app, format, database schema version and when it was made

It does **not** contain `SECRET_KEY` (it's an environment variable). Use the same `SECRET_KEY` on a new server so saved email passwords and backup destination logins keep working. If it differs, the restore still works and tells you; you then re-enter those passwords.

A **business backup** (`vsi-business-<address>-….tgz`) holds one business's data and images as JSON, for their records or before big changes. Password hashes and sign-in sessions are left out. It can't be restored with the Restore button.

## Restore

**Restore a backup…** uploads a file and checks all of it before changing anything:

- it must be a VSI backup (manifest), with no unsafe paths inside
- the database must load cleanly and have at least one admin account
- backups from a **newer** version of VSI are refused: update this server first
- protected backups need their passphrase

When the checks pass the app restarts (a few seconds) and swaps the backup in before it opens the database. If anything goes wrong during the swap, it puts the old data back. The replaced data is kept until you press **Delete it** on the Backups page. Everyone is signed out; sign in with an account from the backup.

The stack uses `restart: unless-stopped`, so Docker brings the app straight back up.

## Moving to a new server

1. On the old server: Backups › **Download backup**.
2. Deploy the stack on the new server (same `SECRET_KEY` if you can).
3. Open the first-time setup link from the app's log (Portainer › Containers › app › Logs).
4. Under the form, choose **Moving from another server? Restore a backup** and pick the file.

The restore option on the setup screen only works with the setup link, and only while the new server has no accounts.

## Automatic backups

On by default: every day at **3am** (server time zone, `TZ`), keeping the newest **14**. Both can be changed. If the server is off at that time, the backup runs when it next starts. Only VSI's own backup files (`vsi-backup-…`) are ever deleted when pruning; anything else in the folder is left alone.

Each destination has an on/off switch, **Test**, **Back up now**, **Remove**, and shows its last result.

### This server

Always there. Files go to the `appdata` volume (`/data/vsi/backups`). Also send copies somewhere else in case the server itself is lost.

### Google Drive

VSI uses your own Google OAuth client, and only the `drive.file` permission (it can see only the files it creates, in a folder called **VSI backups**).

1. [Google Cloud Console](https://console.cloud.google.com/) › create a project › **APIs & Services › Library** › enable **Google Drive API**.
2. **OAuth consent screen**: External, add your email as a contact. Then **Publish app** so it says **In production**. While it says *Testing*, Google stops the connection after 7 days.
3. **Credentials › Create credentials › OAuth client ID › Web application**. Add the **Authorised redirect URI** shown in VSI, which is `APP_URL/api/host/backup/drive/callback`, e.g. `https://vsi.nz/api/host/backup/drive/callback`.
4. In VSI: **+ Google Drive**, paste the client ID and secret, **Save and connect**, then approve in Google.

Google needs the site on **https with a real domain** (not an IP address or `localhost`), and `APP_URL` must be that address.

### Nextcloud / WebDAV

- Folder address for Nextcloud: `https://cloud.example.com/remote.php/dav/files/USERNAME/VSI%20backups` (the folder is created if it isn't there).
- Use an **app password** (Nextcloud › Settings › Security › Devices & sessions), not your main password.

### S3-compatible (AWS, Backblaze B2, Wasabi, MinIO, Cloudflare R2)

Endpoint, region, bucket, optional folder (prefix), access key and secret key. Turn on **path-style** for MinIO and most non-AWS services. Use a key that can only reach this bucket.

## Passphrase protection

Optional. When set, every backup file is encrypted (scrypt + AES-256-GCM) and named `.tgz.enc`, downloads included. You need the passphrase to restore. **A lost passphrase can't be recovered, and nor can the backups made with it.** Store it in your password manager.

## Security notes

- Destination passwords, keys and the passphrase are stored encrypted with `SECRET_KEY` and are never sent to the browser.
- Backup files contain visitor names, phone numbers and signatures. Keep them private.
- Only one backup or restore runs at a time.
