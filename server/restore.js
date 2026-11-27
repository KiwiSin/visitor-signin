// Restoring a whole-site backup.
// 1. stageRestore() (from the Host console): checks the file BEFORE anything changes, restores the
//    database into a separate staging database and unpacks the uploads into restore-pending/.
// 2. The process exits; Docker (restart: unless-stopped) starts it again.
// 3. applyPendingRestore() runs at start-up, before the app opens the database: the current database
//    is renamed aside (never deleted), the staged one takes its name, and the uploads are swapped the
//    same way. Any failure puts everything back.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { config } from './config.js';
import { dbName, dbUrl, keyFingerprint, SCHEMA } from './backup/archive.js';
import { decryptStream, isEncryptedFile } from './backup/crypto.js';

const run = promisify(execFile);
export const pendingDir = path.join(config.appDataDir, 'restore-pending');
export const previousDir = path.join(config.appDataDir, 'pre-restore');
const incoming = path.join(config.appDataDir, 'restore-incoming.tgz');
const decrypted = path.join(config.appDataDir, 'restore-incoming.dec.tgz');
const stageDbName = () => `${dbName()}_restore_stage`.slice(0, 63);
const ident = (s) => `"${String(s).replace(/"/g, '""')}"`;

export class RestoreError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

async function admin(fn, { attempts = 1 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    const c = new pg.Client({ connectionString: dbUrl('postgres') });
    try {
      await c.connect();
      try { return await fn(c); } finally { await c.end().catch(() => {}); }
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1 && /ECONNREFUSED|starting up|ENOTFOUND|EAI_AGAIN/.test(String(e?.message || e?.code))) {
        await new Promise((r) => setTimeout(r, 2000));
      } else throw e;
    }
  }
  throw lastErr;
}

/** Names inside the archive must stay inside it, and only plain files and folders are allowed. */
async function checkArchive(file) {
  const { stdout: names } = await run('tar', ['-tzf', file], { maxBuffer: 256 * 1024 * 1024 });
  const { stdout: long } = await run('tar', ['-tvzf', file], { maxBuffer: 256 * 1024 * 1024 });
  for (const n of names.split('\n').filter(Boolean)) {
    if (n.startsWith('/') || n.split('/').includes('..')) throw new Error('unsafe path');
  }
  for (const l of long.split('\n').filter(Boolean)) if (!'-d'.includes(l[0])) throw new Error('unsafe entry');
}

const cleanupIncoming = () => { for (const f of [incoming, decrypted]) fs.rmSync(f, { force: true }); };

/**
 * Save the uploaded stream, check it and stage it. Throws RestoreError with a message for the
 * person on any problem; nothing about the running site changes until the restart.
 */
export async function stageRestore(fileStream, passphrase) {
  fs.mkdirSync(config.appDataDir, { recursive: true });
  cleanupIncoming();
  fs.rmSync(pendingDir, { recursive: true, force: true });
  const stage = stageDbName();
  const dropStage = () => admin((c) => c.query(`DROP DATABASE IF EXISTS ${ident(stage)} WITH (FORCE)`)).catch(() => {});
  try {
    await pipeline(fileStream, fs.createWriteStream(incoming));
    if (fileStream.truncated) throw new RestoreError('That file is too large.', 413);
    if (fs.statSync(incoming).size < 20) throw new RestoreError('That doesn’t look like a VSI backup.');

    let archive = incoming;
    if (isEncryptedFile(incoming)) {
      if (!passphrase) throw new RestoreError('This backup is protected with a passphrase. Enter it to restore.', 400);
      try { await pipeline(fs.createReadStream(incoming), decryptStream(passphrase), fs.createWriteStream(decrypted)); } catch {
        throw new RestoreError('That passphrase doesn’t open this backup, or the file is damaged.');
      }
      archive = decrypted;
    }

    try { await checkArchive(archive); } catch { throw new RestoreError('That doesn’t look like a VSI backup.'); }
    fs.mkdirSync(pendingDir, { recursive: true });
    try { await run('tar', ['-xzf', archive, '--no-same-owner', '--no-same-permissions', '-C', pendingDir]); } catch {
      throw new RestoreError('The backup file is damaged or incomplete.');
    }

    let manifest = null;
    try { manifest = JSON.parse(fs.readFileSync(path.join(pendingDir, 'manifest.json'), 'utf8')); } catch { /* checked below */ }
    if (manifest?.app !== 'vsi') throw new RestoreError('That doesn’t look like a VSI backup.');
    if (manifest.kind === 'business') throw new RestoreError('That is a backup of one business. Restore here needs a whole-site backup (vsi-backup-….tgz).');
    if (!fs.existsSync(path.join(pendingDir, 'database.dump'))) throw new RestoreError('That backup has no database in it.');
    if (Number(manifest.schema) > SCHEMA) {
      throw new RestoreError('This backup was made by a newer version of VSI. Update this server first (Pull and redeploy), then restore it.');
    }

    // Restore the database into a staging database and check it.
    await dropStage();
    await admin((c) => c.query(`CREATE DATABASE ${ident(stage)}`));
    try {
      await run('pg_restore', ['--no-owner', '--no-privileges', '--exit-on-error', `--dbname=${dbUrl(stage)}`, path.join(pendingDir, 'database.dump')], { maxBuffer: 64 * 1024 * 1024 });
    } catch {
      await dropStage();
      throw new RestoreError('The database inside that backup couldn’t be read.');
    }
    const c = new pg.Client({ connectionString: dbUrl(stage) });
    await c.connect();
    try {
      const users = (await c.query('SELECT count(*)::int AS n FROM admin_users')).rows[0].n;
      const applied = parseInt((await c.query('SELECT max(name) AS name FROM schema_migrations')).rows[0].name || '0', 10) || 0;
      if (users < 1) throw new RestoreError('The database inside that backup has no admin accounts, so nobody could sign in. It wasn’t restored.');
      if (applied > SCHEMA) throw new RestoreError('This backup was made by a newer version of VSI. Update this server first, then restore it.');
    } catch (e) {
      await c.end().catch(() => {});
      await dropStage();
      if (e instanceof RestoreError) throw e;
      throw new RestoreError('The database inside that backup is damaged or empty.');
    }
    await c.end().catch(() => {});

    fs.rmSync(path.join(pendingDir, 'database.dump'), { force: true });
    fs.mkdirSync(path.join(pendingDir, 'uploads'), { recursive: true });
    const keyMismatch = !!manifest.keyFingerprint && manifest.keyFingerprint !== keyFingerprint();
    fs.writeFileSync(path.join(pendingDir, 'ready.json'), JSON.stringify({ stageDb: stage, at: new Date().toISOString(), manifest, keyMismatch }));
    return { manifest, keyMismatch };
  } catch (e) {
    fs.rmSync(pendingDir, { recursive: true, force: true });
    throw e;
  } finally {
    cleanupIncoming();
  }
}

function move(src, dst) {
  try { fs.renameSync(src, dst); } catch (e) {
    if (e.code !== 'EXDEV') throw e; // a different volume: copy, then remove
    fs.cpSync(src, dst, { recursive: true, preserveTimestamps: true });
    fs.rmSync(src, { recursive: true, force: true });
  }
}
const moveContents = (from, to) => {
  fs.mkdirSync(to, { recursive: true });
  const moved = [];
  for (const n of fs.existsSync(from) ? fs.readdirSync(from) : []) { move(path.join(from, n), path.join(to, n)); moved.push(n); }
  return moved;
};

/** At start-up, before the database is opened. Swaps in a staged restore; rolls back on any failure. */
export async function applyPendingRestore(log) {
  const readyFile = path.join(pendingDir, 'ready.json');
  if (!fs.existsSync(readyFile)) {
    fs.rmSync(pendingDir, { recursive: true, force: true });
    return null;
  }
  const ready = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
  const current = dbName();
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 12);
  const prevDb = `${current}_prerestore_${stamp}`.slice(0, 63);
  const steps = [];
  try {
    await admin(async (c) => {
      const exists = (await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [ready.stageDb])).rowCount;
      if (!exists) throw new Error('the staged database is missing');
      // Only one set of previous data is kept: drop the older one first.
      const old = fs.existsSync(path.join(previousDir, 'info.json')) ? JSON.parse(fs.readFileSync(path.join(previousDir, 'info.json'), 'utf8')) : null;
      if (old?.db) await c.query(`DROP DATABASE IF EXISTS ${ident(old.db)} WITH (FORCE)`);
      // Close other connections (e.g. the backup container), then swap the names.
      await c.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [current]);
      await c.query(`ALTER DATABASE ${ident(current)} RENAME TO ${ident(prevDb)}`);
      steps.push('db-aside');
      await c.query(`ALTER DATABASE ${ident(ready.stageDb)} RENAME TO ${ident(current)}`);
      steps.push('db-in');
    }, { attempts: 30 });

    fs.rmSync(previousDir, { recursive: true, force: true });
    fs.mkdirSync(previousDir, { recursive: true });
    fs.mkdirSync(config.uploadDir, { recursive: true });
    moveContents(config.uploadDir, path.join(previousDir, 'uploads'));
    steps.push('uploads-aside');
    moveContents(path.join(pendingDir, 'uploads'), config.uploadDir);
    steps.push('uploads-in');
    fs.writeFileSync(path.join(previousDir, 'info.json'), JSON.stringify({ at: new Date().toISOString(), db: prevDb, restoredFrom: ready.manifest?.createdAt, keyMismatch: ready.keyMismatch }));
    fs.rmSync(pendingDir, { recursive: true, force: true });
    log.info({ previous: prevDb }, 'Restore applied. The previous data is kept until you delete it in the Host console.');
    return { ok: true, keyMismatch: ready.keyMismatch };
  } catch (e) {
    log.error({ err: e.message }, 'Restore failed; putting the previous data back');
    try {
      if (steps.includes('uploads-in')) moveContents(config.uploadDir, path.join(pendingDir, 'uploads-failed'));
      if (steps.includes('uploads-aside')) moveContents(path.join(previousDir, 'uploads'), config.uploadDir);
      await admin(async (c) => {
        if (steps.includes('db-in')) await c.query(`ALTER DATABASE ${ident(current)} RENAME TO ${ident(ready.stageDb)}`);
        if (steps.includes('db-aside')) await c.query(`ALTER DATABASE ${ident(prevDb)} RENAME TO ${ident(current)}`);
        await c.query(`DROP DATABASE IF EXISTS ${ident(ready.stageDb)} WITH (FORCE)`);
      }, { attempts: 5 });
    } catch (e2) { log.error({ err: e2.message }, 'Rolling back the restore also failed. Check the database names in Postgres.'); }
    fs.rmSync(pendingDir, { recursive: true, force: true });
    return { ok: false, error: e.message };
  }
}

export function previousInfo() {
  try { return JSON.parse(fs.readFileSync(path.join(previousDir, 'info.json'), 'utf8')); } catch { return null; }
}

export async function deletePrevious() {
  const info = previousInfo();
  if (info?.db) await admin((c) => c.query(`DROP DATABASE IF EXISTS ${ident(info.db)} WITH (FORCE)`));
  fs.rmSync(previousDir, { recursive: true, force: true });
}
