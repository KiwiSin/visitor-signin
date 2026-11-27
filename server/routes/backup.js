// Host console › Backups: download, per-business backup, automatic backups to destinations, restore.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { audit, currentUser, requireHost } from '../auth.js';
import { businessById } from '../business.js';
import { config } from '../config.js';
import { one } from '../db.js';
import { encrypt, decrypt } from '../security.js';
import { businessArchiveStream, siteArchiveStream } from '../backup/archive.js';
import { isBackupName } from '../backup/names.js';
import { createDriveFolder, exchangeGoogleCode, RemoteError } from '../backup/remote.js';
import {
  loadConfig, localDir, newId, openCfg, passphraseOf, runBackups, saveConfig, sealCfg, state, takeLock, testDestination,
} from '../backup/service.js';
import { deletePrevious, previousInfo, RestoreError, stageRestore } from '../restore.js';
import { isSetupToken } from './auth.js';

const str = (v, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const bad = (reply, error) => reply.code(400).send({ error });
const redirectUri = () => `${config.appUrl}/api/host/backup/drive/callback`;
const oauthStates = new Map();

const view = (d) => {
  let c = {};
  try { c = openCfg(d); } catch { /* key changed */ }
  const summary = d.type === 'local' ? 'Kept in the app’s data volume on this server'
    : d.type === 'webdav' ? `${c.url ?? ''} · ${c.username ?? ''}`
      : d.type === 's3' ? `${c.bucket ?? ''} at ${c.endpoint ?? ''}${c.prefix ? ` / ${c.prefix}` : ''}`
        : 'Google Drive · folder “VSI backups”';
  return { id: d.id, type: d.type, name: d.name, enabled: d.enabled, summary, lastAt: d.lastAt ?? null, lastOk: d.lastOk ?? null, lastMsg: d.lastMsg ?? null };
};

function localFiles() {
  try {
    return fs.readdirSync(localDir).filter(isBackupName).sort().reverse()
      .map((name) => { const st = fs.statSync(path.join(localDir, name)); return { name, size: st.size, at: st.mtime.toISOString() }; });
  } catch { return []; }
}

/** Sends a backup stream as a download while holding the shared lock. */
function sendArchive(reply, request, make) {
  let release;
  try { release = takeLock(); } catch (e) { return reply.code(409).send({ error: e.message }); }
  return make().then((a) => {
    const end = () => release();
    a.stream.on('close', end);
    a.stream.on('error', end);
    a.done.catch((e) => request.log.error(e, 'Backup archive failed'));
    return reply.header('content-type', 'application/gzip')
      .header('content-disposition', `attachment; filename="${a.name}"`)
      .header('cache-control', 'no-store')
      .send(a.stream);
  }).catch((e) => {
    release();
    request.log.error(e, 'Backup failed');
    return reply.code(500).send({ error: `Couldn’t make the backup: ${e.message}` });
  });
}

export default async function backupRoutes(app) {
  app.register(async (h) => {
    h.addHook('preHandler', requireHost);

    h.get('/api/host/backup/info', async () => ({
      busy: state.busy,
      previous: previousInfo(),
      local: localFiles(),
      buildVersion: String(process.env.APP_VERSION || 'dev').slice(0, 7),
    }));

    h.delete('/api/host/backup/previous', async (request) => {
      await deletePrevious();
      await audit(request.user.id, 'backup.previous.delete');
      return { ok: true };
    });

    // ----- Downloads -----
    h.get('/api/host/backup/download', async (request, reply) => {
      const pass = passphraseOf(await loadConfig());
      await audit(request.user.id, 'backup.download');
      return sendArchive(reply, request, () => siteArchiveStream(pass));
    });

    h.get('/api/host/backup/business/:id', async (request, reply) => {
      const b = await businessById(Number(request.params.id));
      if (!b) return reply.code(404).send({ error: 'Business not found.' });
      const pass = passphraseOf(await loadConfig());
      await audit(request.user.id, 'backup.business', { id: b.id }, b.id);
      return sendArchive(reply, request, () => businessArchiveStream(b, pass));
    });

    h.get('/api/host/backup/local/:name', async (request, reply) => {
      const name = String(request.params.name);
      const file = path.join(localDir, name);
      if (!isBackupName(name) || !fs.existsSync(file)) return reply.code(404).send({ error: 'That backup isn’t on this server any more.' });
      return reply.header('content-type', 'application/gzip').header('content-disposition', `attachment; filename="${name}"`)
        .header('cache-control', 'no-store').send(fs.createReadStream(file));
    });

    // ----- Automatic backups -----
    h.get('/api/host/backup/config', async () => {
      const c = await loadConfig();
      return {
        schedule: { enabled: c.schedule.enabled, hour: c.schedule.hour, keep: c.schedule.keep, lastDay: c.schedule.lastDay },
        encrypted: !!c.passphrase,
        google: c.google ? { clientId: c.google.clientId, hasSecret: !!c.google.clientSecret } : null,
        redirectUri: redirectUri(),
        httpsOk: config.appUrl.startsWith('https://'),
        timeZone: process.env.TZ || 'server time',
        destinations: c.destinations.map(view),
      };
    });

    h.put('/api/host/backup/schedule', async (request, reply) => {
      const b = request.body || {};
      const hour = Number(b.hour);
      const keep = Number(b.keep);
      if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(keep) || keep < 1 || keep > 365) {
        return bad(reply, 'Choose an hour from 0 to 23, and keep between 1 and 365 copies.');
      }
      const c = await loadConfig();
      c.schedule = { ...c.schedule, enabled: b.enabled !== false, hour, keep };
      await saveConfig(c);
      await audit(request.user.id, 'backup.schedule', c.schedule);
      return { ok: true };
    });

    h.put('/api/host/backup/passphrase', async (request, reply) => {
      const p = request.body?.passphrase;
      if (p !== null && (typeof p !== 'string' || p.length < 8 || p.length > 200)) return bad(reply, 'Use a passphrase of at least 8 characters.');
      const c = await loadConfig();
      c.passphrase = p ? encrypt(p) : null;
      await saveConfig(c);
      await audit(request.user.id, p ? 'backup.passphrase.set' : 'backup.passphrase.off');
      return { ok: true };
    });

    h.put('/api/host/backup/google', async (request, reply) => {
      const clientId = str(request.body?.clientId);
      const clientSecret = str(request.body?.clientSecret);
      if (clientId.length < 10) return bad(reply, 'Paste the OAuth client ID from Google Cloud.');
      const c = await loadConfig();
      const secret = clientSecret ? encrypt(clientSecret) : c.google?.clientSecret;
      if (!secret) return bad(reply, 'Paste the client secret too.');
      c.google = { clientId, clientSecret: secret };
      await saveConfig(c);
      return { ok: true };
    });

    h.post('/api/host/backup/destinations', async (request, reply) => {
      const b = request.body || {};
      const name = str(b.name, 60);
      if (!name) return bad(reply, 'Give it a name.');
      let cfg;
      if (b.type === 'webdav') {
        const url = str(b.url, 500);
        if (!/^https?:\/\/[^/]+/.test(url)) return bad(reply, 'Enter the full folder address, starting with https://');
        if (!str(b.username)) return bad(reply, 'Enter the username.');
        if (!b.password) return bad(reply, 'Enter the password or app password.');
        cfg = { url, username: str(b.username), password: String(b.password) };
      } else if (b.type === 's3') {
        for (const [k, msg] of [['endpoint', 'Enter the endpoint.'], ['region', 'Enter the region.'], ['bucket', 'Enter the bucket name.'], ['accessKey', 'Enter the access key.'], ['secretKey', 'Enter the secret key.']]) {
          if (!str(b[k])) return bad(reply, msg);
        }
        cfg = { endpoint: str(b.endpoint), region: str(b.region, 60), bucket: str(b.bucket, 200), prefix: str(b.prefix, 200), accessKey: str(b.accessKey), secretKey: String(b.secretKey).trim(), pathStyle: b.pathStyle !== false };
      } else return bad(reply, 'Choose a destination type.');
      const c = await loadConfig();
      const d = { id: newId(), type: b.type, name, enabled: true, cfg: sealCfg(cfg) };
      c.destinations.push(d);
      await saveConfig(c);
      await audit(request.user.id, 'backup.destination.add', { type: d.type, name });
      return view(d);
    });

    h.patch('/api/host/backup/destinations/:id', async (request, reply) => {
      const c = await loadConfig();
      const d = c.destinations.find((x) => x.id === request.params.id);
      if (!d) return reply.code(404).send({ error: 'That destination is gone.' });
      if (typeof request.body?.enabled === 'boolean') d.enabled = request.body.enabled;
      if (str(request.body?.name, 60)) d.name = str(request.body.name, 60);
      await saveConfig(c);
      return view(d);
    });

    h.delete('/api/host/backup/destinations/:id', async (request) => {
      const c = await loadConfig();
      c.destinations = c.destinations.filter((x) => x.id !== request.params.id);
      await saveConfig(c);
      await audit(request.user.id, 'backup.destination.remove', { id: request.params.id });
      return { ok: true };
    });

    h.post('/api/host/backup/destinations/:id/test', async (request, reply) => {
      const d = (await loadConfig()).destinations.find((x) => x.id === request.params.id);
      if (!d) return reply.code(404).send({ error: 'That destination is gone.' });
      try { return { ok: true, message: await testDestination(d) }; } catch (e) {
        // 422, not 5xx: proxies replace 5xx pages and would hide this message.
        return reply.code(422).send({ error: e instanceof RemoteError ? e.message : `The test failed: ${e.message}` });
      }
    });

    h.post('/api/host/backup/run', async (request, reply) => {
      try {
        const results = await runBackups(request.body?.id ? String(request.body.id) : undefined, request.log);
        await audit(request.user.id, 'backup.run', { results: results.length });
        return { results };
      } catch (e) {
        return reply.code(422).send({ error: e instanceof RemoteError ? e.message : `The backup failed: ${e.message}` });
      }
    });

    // ----- Google Drive sign-in (OAuth web flow, scope drive.file only) -----
    h.get('/api/host/backup/drive/start', async (request, reply) => {
      const g = (await loadConfig()).google;
      if (!g) return reply.redirect('/host/backups?drive=needs-keys');
      const st = crypto.randomBytes(16).toString('hex');
      oauthStates.set(st, Date.now() + 10 * 60_000);
      const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      u.search = new URLSearchParams({
        client_id: g.clientId, redirect_uri: redirectUri(), response_type: 'code',
        scope: 'https://www.googleapis.com/auth/drive.file', access_type: 'offline', prompt: 'consent', state: st,
      }).toString();
      return reply.redirect(u.toString());
    });

    h.get('/api/host/backup/drive/callback', async (request, reply) => {
      const q = request.query || {};
      const ok = q.state && (oauthStates.get(q.state) ?? 0) > Date.now();
      if (q.state) oauthStates.delete(q.state);
      if (q.error || !q.code || !ok) return reply.redirect('/host/backups?drive=denied');
      const c = await loadConfig();
      if (!c.google) return reply.redirect('/host/backups?drive=needs-keys');
      try {
        const secret = decrypt(c.google.clientSecret);
        const j = await exchangeGoogleCode({ clientId: c.google.clientId, clientSecret: secret, code: String(q.code), redirectUri: redirectUri() });
        if (!j.refresh_token) return reply.redirect('/host/backups?drive=no-refresh');
        const folderId = await createDriveFolder(c.google.clientId, secret, j.refresh_token);
        c.destinations = c.destinations.filter((d) => d.type !== 'gdrive');
        c.destinations.push({ id: newId(), type: 'gdrive', name: 'Google Drive', enabled: true, cfg: sealCfg({ clientId: c.google.clientId, clientSecret: secret, refreshToken: j.refresh_token, folderId }) });
        await saveConfig(c);
        await audit(request.user.id, 'backup.drive.connect');
        return reply.redirect('/host/backups?drive=connected');
      } catch (e) {
        request.log.error(e, 'Google Drive connect failed');
        return reply.redirect('/host/backups?drive=failed');
      }
    });
  });

  // ----- Restore -----
  // Host Admins any time. On a brand-new install (no accounts yet) the first-run setup link's token
  // is enough, so a new server can be set up straight from a backup.
  app.post('/api/host/restore', async (request, reply) => {
    const { n } = await one('SELECT count(*)::int AS n FROM admin_users');
    if (n > 0) {
      const u = await currentUser(request);
      if (!u) return reply.code(401).send({ error: 'Please sign in.' });
      if (!u.is_host) return reply.code(403).send({ error: 'Only a Host Admin can restore a backup.' });
      request.user = u;
    } else if (!isSetupToken(String(request.headers['x-setup-token'] || ''))) {
      return reply.code(403).send({ error: 'Open the first-time setup link from the server log, then restore from there.' });
    }
    let release;
    try { release = takeLock(); } catch (e) { return reply.code(409).send({ error: e.message }); }
    try {
      const part = await request.file({ limits: { fileSize: 20 * 1024 ** 3, files: 1 } });
      if (!part) { release(); return bad(reply, 'Choose a backup file.'); }
      const raw = request.headers['x-backup-passphrase'];
      const pass = typeof raw === 'string' && raw ? decodeURIComponent(raw) : '';
      const r = await stageRestore(part.file, pass);
      if (request.user) await audit(request.user.id, 'backup.restore', { from: r.manifest.createdAt });
      request.log.warn({ from: r.manifest.createdAt }, 'Restore staged; restarting to apply it');
      // The swap happens as the server starts again, before anything opens the database.
      setTimeout(() => process.exit(0), 800);
      return { ok: true, restarting: true, restoredFrom: r.manifest.createdAt, counts: r.manifest.counts, keyMismatch: r.keyMismatch };
    } catch (e) {
      release();
      if (e instanceof RestoreError) return reply.code(e.status).send({ error: e.message });
      request.log.error(e, 'Restore failed');
      return reply.code(422).send({ error: `The restore failed and nothing was changed: ${e.message}` });
    }
  });
}
