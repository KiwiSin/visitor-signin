// Making backup files.
// Whole site: one .tgz with a consistent database snapshot (pg_dump, safe while the app runs),
// every uploaded file and manifest.json. The SECRET_KEY lives in the stack settings, not in the
// data, so it is not in the file; the manifest records a fingerprint of it so a restore can warn
// when the new server uses a different key.
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { config } from '../config.js';
import { many, one } from '../db.js';
import { encryptStream } from './crypto.js';
import { backupName, businessBackupName } from './names.js';

const run = promisify(execFile);
export const APP = 'vsi';
export const FORMAT = 1;
export const tmpDir = path.join(config.appDataDir, '.backup-tmp');

/** The newest migration this version of the app knows about (e.g. 6 for 006_admin_links.sql). */
export const SCHEMA = Math.max(0, ...fs.readdirSync(config.migrationsDir).filter((f) => f.endsWith('.sql')).map((f) => parseInt(f, 10) || 0));
export const keyFingerprint = (key = config.secretKey) => crypto.createHash('sha256').update(`vsi:${key}`).digest('hex').slice(0, 16);

/** The same database server, a different database (e.g. "postgres" for admin work). */
export function dbUrl(name) {
  const u = new URL(config.databaseUrl);
  if (name) u.pathname = `/${name}`;
  return u.toString();
}
export const dbName = () => decodeURIComponent(new URL(config.databaseUrl).pathname.replace(/^\//, ''));

const newId = () => crypto.randomBytes(5).toString('hex');

/** Runs pg_dump into a staging folder and writes the manifest. Returns the staging folder. */
async function stageSite() {
  const stage = path.join(tmpDir, `site-${newId()}`);
  fs.mkdirSync(stage, { recursive: true });
  try {
    await run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', `--dbname=${dbUrl()}`, `--file=${path.join(stage, 'database.dump')}`], { maxBuffer: 16 * 1024 * 1024 });
    const applied = await one(`SELECT max(name) AS name FROM schema_migrations`);
    const counts = await one(`SELECT (SELECT count(*)::int FROM businesses) AS businesses, (SELECT count(*)::int FROM admin_users) AS admins, (SELECT count(*)::int FROM visits) AS visits`);
    fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify({
      app: APP, kind: 'site', format: FORMAT,
      schema: parseInt(applied?.name || '0', 10) || 0,
      version: String(process.env.APP_VERSION || 'dev').slice(0, 7),
      createdAt: new Date().toISOString(),
      keyFingerprint: keyFingerprint(),
      counts,
    }, null, 1));
    return stage;
  } catch (e) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw e;
  }
}

function tarStream(args, cleanup) {
  const tar = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  tar.stderr.on('data', (d) => { err += d; });
  const done = new Promise((res, rej) => tar.on('close', (code) => (code === 0 ? res() : rej(new Error(`tar failed: ${err.trim() || code}`)))));
  done.catch(() => {}).finally(cleanup);
  return { stdout: tar.stdout, done, kill: () => { if (tar.exitCode === null) tar.kill(); } };
}

/** Whole site as a gzip'd tar stream (for "Download backup"). Encrypted when a passphrase is given. */
export async function siteArchiveStream(passphrase) {
  const stage = await stageSite();
  const cleanup = () => fs.rmSync(stage, { recursive: true, force: true });
  const names = ['manifest.json', 'database.dump'];
  if (fs.existsSync(config.uploadDir)) {
    // A link named "uploads" inside the staging folder; -h stores the real files under uploads/.
    fs.symlinkSync(config.uploadDir, path.join(stage, 'uploads'), 'dir');
    names.push('uploads');
  }
  const t = tarStream(['-czhf', '-', '-C', stage, ...names], cleanup);
  const stream = passphrase ? t.stdout.pipe(encryptStream(passphrase)) : t.stdout;
  stream.on('close', t.kill);
  return { stream, done: t.done, name: backupName(!!passphrase) };
}

/** Whole site written to a temporary file (known size, for uploading to destinations). */
export async function siteArchiveToFile(passphrase) {
  fs.mkdirSync(tmpDir, { recursive: true });
  const a = await siteArchiveStream(passphrase);
  const file = path.join(tmpDir, `${newId()}-${a.name}`);
  try {
    await pipeline(a.stream, fs.createWriteStream(file));
    await a.done;
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
  return { file, name: a.name, size: fs.statSync(file).size, cleanup: () => fs.rmSync(file, { force: true }) };
}

// ---------------------------------------------------------------- one business
/** Every table that belongs to a business (has a business_id column). */
async function businessTables() {
  return (await many(`SELECT table_name FROM information_schema.columns
                       WHERE table_schema = 'public' AND column_name = 'business_id' ORDER BY table_name`)).map((r) => r.table_name);
}

/**
 * One business as a .tgz: business.json (its row, settings and every record that belongs to it),
 * the uploaded files it uses (logos, wallpapers, signatures) and manifest.json.
 */
export async function businessArchiveStream(business, passphrase) {
  const stage = path.join(tmpDir, `biz-${newId()}`);
  fs.mkdirSync(path.join(stage, 'uploads'), { recursive: true });
  const cleanup = () => fs.rmSync(stage, { recursive: true, force: true });
  try {
    const data = { business: await one('SELECT * FROM businesses WHERE id = $1', [business.id]), tables: {} };
    delete data.business.setup_token_hash;
    for (const t of await businessTables()) {
      data.tables[t] = await many(`SELECT * FROM "${t.replace(/"/g, '')}" WHERE business_id = $1`, [business.id]);
    }
    // Rows that belong to a business through a parent row.
    data.tables.staff_group_members = await many(
      `SELECT m.* FROM staff_group_members m JOIN staff s ON s.id = m.staff_id WHERE s.business_id = $1`, [business.id]);
    data.tables.admin_business_links = await many('SELECT * FROM admin_business_links WHERE business_id = $1', [business.id]);
    // Never put password or session hashes, or saved secrets, into a business export.
    for (const u of data.tables.admin_users || []) delete u.password_hash;
    delete data.tables.sessions;
    const json = JSON.stringify(data, null, 1);
    fs.writeFileSync(path.join(stage, 'business.json'), json);
    // Logos and wallpapers (served as /uploads/<name> from uploads/public) and visit signatures (uploads/private).
    let files = 0;
    const copy = (sub, name) => {
      const src = path.join(config.uploadDir, sub, path.basename(name));
      if (!fs.existsSync(src)) return;
      fs.mkdirSync(path.join(stage, 'uploads', sub), { recursive: true });
      fs.copyFileSync(src, path.join(stage, 'uploads', sub, path.basename(name)));
      files++;
    };
    for (const m of new Set(json.match(/\/uploads\/[A-Za-z0-9._-]+/g) || [])) copy('public', m);
    for (const v of data.tables.visits || []) if (v.signature_file) copy('private', v.signature_file);
    const applied = await one(`SELECT max(name) AS name FROM schema_migrations`);
    fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify({
      app: APP, kind: 'business', format: FORMAT, schema: parseInt(applied?.name || '0', 10) || 0,
      business: { id: business.id, slug: business.slug, name: business.name },
      version: String(process.env.APP_VERSION || 'dev').slice(0, 7), createdAt: new Date().toISOString(),
      counts: Object.fromEntries(Object.entries(data.tables).map(([k, v]) => [k, v.length])), files,
    }, null, 1));
  } catch (e) {
    cleanup();
    throw e;
  }
  const t = tarStream(['-czf', '-', '-C', stage, 'manifest.json', 'business.json', 'uploads'], cleanup);
  const stream = passphrase ? t.stdout.pipe(encryptStream(passphrase)) : t.stdout;
  stream.on('close', t.kill);
  return { stream, done: t.done, name: businessBackupName(business.slug, !!passphrase) };
}
