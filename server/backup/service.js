// Backup settings, sending backups to destinations, and the nightly schedule.
// Settings live in the database (platform_settings "_backup"), so a restored server keeps the same
// destinations and schedule. Destination credentials and the passphrase are encrypted with SECRET_KEY.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { one, query } from '../db.js';
import { decrypt, encrypt } from '../security.js';
import { siteArchiveToFile, tmpDir } from './archive.js';
import { isBackupName } from './names.js';
import { drive, local, RemoteError, s3, webdav } from './remote.js';

const KEY = '_backup';
export const localDir = path.join(config.appDataDir, 'backups');
const DEFAULT = {
  schedule: { enabled: true, hour: 3, keep: 14, lastDay: null },
  passphrase: null, // encrypted
  google: null, // { clientId, clientSecret (encrypted) }
  destinations: [{ id: 'local', type: 'local', name: 'This server', enabled: true, cfg: null }],
};

export async function loadConfig() {
  const row = await one('SELECT value FROM platform_settings WHERE key = $1', [KEY]);
  const v = row?.value || {};
  return { ...structuredClone(DEFAULT), ...v, schedule: { ...DEFAULT.schedule, ...(v.schedule || {}) }, destinations: v.destinations || structuredClone(DEFAULT.destinations) };
}
export async function saveConfig(c) {
  await query(`INSERT INTO platform_settings (key, value, updated_at) VALUES ($1, $2, now())
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [KEY, JSON.stringify(c)]);
}
export const sealCfg = (o) => encrypt(JSON.stringify(o));
export const openCfg = (d) => (d.cfg ? JSON.parse(decrypt(d.cfg)) : {});
export const passphraseOf = (c) => { try { return c.passphrase ? decrypt(c.passphrase) : null; } catch { return null; } };
export const newId = () => crypto.randomBytes(4).toString('hex');

export function remoteFor(d) {
  if (d.type === 'local') return local(localDir);
  const c = openCfg(d);
  if (d.type === 'webdav') return webdav(c);
  if (d.type === 's3') return s3(c);
  return drive(c);
}

/** One shared lock for backups, restores and scheduled runs. */
export const state = { busy: false };
export function takeLock() {
  if (state.busy) throw new RemoteError('A backup or restore is already running. Try again in a minute.');
  state.busy = true;
  return () => { state.busy = false; };
}

const message = (e) => (e instanceof RemoteError ? e.message : e?.message ?? 'Unknown error');

/** Keep the newest `keep` of OUR backup files; never touch anything else in the folder. */
export async function prune(r, justMade, keep) {
  const names = (await r.list()).filter(isBackupName).sort().reverse();
  for (const old of names.slice(Math.max(keep, 1))) if (old !== justMade) await r.remove(old);
}

/** Make one backup file and send it to each chosen destination (all switched-on ones by default). */
export async function runBackups(only, log) {
  const release = takeLock();
  try {
    const cfg = await loadConfig();
    const targets = cfg.destinations.filter((d) => (only ? d.id === only : d.enabled));
    if (!targets.length) throw new RemoteError('No backup destination is switched on.');
    const f = await siteArchiveToFile(passphraseOf(cfg));
    try {
      for (const d of targets) {
        try {
          const r = remoteFor(d);
          await r.put(f.name, f.file, f.size);
          await prune(r, f.name, cfg.schedule.keep);
          Object.assign(d, { lastOk: true, lastMsg: `Saved ${f.name} (${(f.size / 1048576).toFixed(1)} MB)` });
          log?.info({ dest: d.name, file: f.name }, 'Backup saved');
        } catch (e) {
          Object.assign(d, { lastOk: false, lastMsg: message(e) });
          log?.error({ dest: d.name, err: message(e) }, 'Backup failed');
        }
        d.lastAt = new Date().toISOString();
      }
    } finally { f.cleanup(); }
    const fresh = await loadConfig(); // keep settings changed while this ran
    for (const d of targets) {
      const t = fresh.destinations.find((x) => x.id === d.id);
      if (t) Object.assign(t, { lastAt: d.lastAt, lastOk: d.lastOk, lastMsg: d.lastMsg });
    }
    await saveConfig(fresh);
    return targets.map((d) => ({ id: d.id, name: d.name, ok: d.lastOk, message: d.lastMsg }));
  } finally { release(); }
}

export async function testDestination(d) {
  const r = remoteFor(d);
  const names = await r.list();
  return `Connected. ${names.length} VSI backup${names.length === 1 ? '' : 's'} there now.`;
}

const dayKey = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/** Clean leftovers, then check every minute whether today's backup is due (server time zone). */
export function startScheduler(log) {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try {
    for (const n of fs.readdirSync(config.appDataDir)) {
      if (n.startsWith('restore-incoming')) fs.rmSync(path.join(config.appDataDir, n), { recursive: true, force: true });
    }
  } catch { /* first start */ }
  const tick = async () => {
    try {
      if (state.busy) return;
      const cfg = await loadConfig();
      const now = new Date();
      if (!cfg.schedule.enabled || !cfg.destinations.some((d) => d.enabled)) return;
      // Due once the hour has passed today; if the server was off at that time it runs when it next starts.
      if (cfg.schedule.lastDay === dayKey(now) || now.getHours() < cfg.schedule.hour) return;
      cfg.schedule.lastDay = dayKey(now); // mark first, so a failure doesn't retry every minute
      await saveConfig(cfg);
      log.info('Running the scheduled backup');
      await runBackups(undefined, log);
    } catch (e) { log.error({ err: message(e) }, 'Scheduled backup failed'); }
  };
  const first = setTimeout(tick, Math.min(30_000, config.backupTickMs));
  const every = setInterval(tick, config.backupTickMs);
  first.unref?.();
  every.unref?.();
  return () => { clearTimeout(first); clearInterval(every); };
}
