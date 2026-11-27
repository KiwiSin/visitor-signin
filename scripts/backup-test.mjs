// Backup & restore end-to-end test. Starts its own two servers (A and B), like Docker would,
// including restarting them after a restore. Needs local Postgres (DATABASE_BASE) and tar.
//   node scripts/backup-test.mjs
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const PG = process.env.DATABASE_BASE || 'postgres://postgres@localhost:5433';
const ROOT = '/tmp/vsi-bktest';
const ok = (c, m) => { if (!c) throw new Error('FAIL ' + m); console.log('  ✓', m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const psql = (sql, db = 'postgres') => execFileSync('psql', [`${PG}/${db}`, '-tAc', sql]).toString().trim();

// ------------------------------------------------------------------ servers
function server(name, port, extraEnv = {}) {
  const dir = path.join(ROOT, name);
  const s = { name, port, url: `http://localhost:${port}`, log: path.join(dir, 'server.log'), proc: null, stopped: false, restarts: 0 };
  s.start = () => {
    const out = fs.openSync(s.log, 'a');
    s.proc = spawn('node', ['server/index.js'], {
      cwd: process.cwd(), stdio: ['ignore', out, out],
      env: { ...process.env, PORT: String(port), DATABASE_URL: `${PG}/bk_${name}`, UPLOAD_DIR: path.join(dir, 'uploads'), APP_DATA_DIR: path.join(dir, 'vsi'),
        APP_URL: s.url, TZ: 'UTC', BACKUP_TICK_MS: '1500', NODE_ENV: 'test', ...extraEnv },
    });
    // Like Docker's "restart: unless-stopped": a clean exit (after a restore) starts it again.
    s.proc.on('exit', (code) => { if (!s.stopped && code === 0) { s.restarts++; setTimeout(s.start, 300); } });
  };
  s.stop = () => { s.stopped = true; s.proc?.kill('SIGTERM'); };
  s.ready = async () => {
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(s.url + '/api/health'); if (r.ok) return; } catch { /* starting */ }
      await sleep(250);
    }
    throw new Error(`${name} did not start: ${fs.readFileSync(s.log, 'utf8').slice(-2000)}`);
  };
  s.setupToken = () => [...fs.readFileSync(s.log, 'utf8').matchAll(/token=([A-Za-z0-9_-]+)/g)].pop()?.[1];
  return s;
}

function client(s) {
  let cookie = '';
  const c = async (p, { method = 'GET', body, form, headers = {}, expect = 200, raw = false } = {}) => {
    const r = await fetch(s.url + p, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: form || (body ? JSON.stringify(body) : undefined),
      redirect: 'manual',
    });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    if (raw) { if (r.status !== expect) throw new Error(`${method} ${p} → ${r.status}: ${(await r.text()).slice(0, 300)}`); return r; }
    const t = await r.text();
    if (r.status !== expect) throw new Error(`${method} ${p} → ${r.status} (expected ${expect}): ${t.slice(0, 400)}`);
    return t ? JSON.parse(t) : null;
  };
  c.reset = () => { cookie = ''; };
  return c;
}

const download = async (c, p, file) => {
  const r = await c(p, { raw: true });
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  return { file, name: /filename="([^"]+)"/.exec(r.headers.get('content-disposition') || '')?.[1] };
};
const tarList = (file) => execFileSync('tar', ['-tzf', file]).toString().split('\n').filter(Boolean);
const restoreForm = (file, name = path.basename(file)) => { const fd = new FormData(); fd.append('file', new Blob([fs.readFileSync(file)]), name); return fd; };

// ------------------------------------------------------------------ mock WebDAV and S3
function mockWebdav(port) {
  const files = new Map();
  const srv = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== 'Basic ' + Buffer.from('backup:app-pass').toString('base64')) { res.writeHead(401); return res.end(); }
    const u = new URL(req.url, 'http://x');
    const name = decodeURIComponent(u.pathname.replace(/^\/dav\/vsi\/?/, ''));
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      if (req.method === 'MKCOL') { res.writeHead(405); return res.end(); }
      if (req.method === 'PUT') { files.set(name, Buffer.concat(chunks)); res.writeHead(201); return res.end(); }
      if (req.method === 'DELETE') { files.delete(name); res.writeHead(204); return res.end(); }
      if (req.method === 'PROPFIND') {
        const items = [...files.keys()].map((n) => `<d:response><d:href>/dav/vsi/${encodeURIComponent(n)}</d:href></d:response>`).join('');
        res.writeHead(207, { 'content-type': 'application/xml' });
        return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/vsi/</d:href></d:response>${items}</d:multistatus>`);
      }
      res.writeHead(400); return res.end();
    });
  });
  srv.listen(port);
  return { srv, files };
}

function mockS3(port) {
  const files = new Map();
  const seen = [];
  const srv = http.createServer((req, res) => {
    const a = req.headers.authorization || '';
    seen.push({ method: req.method, auth: a, sha: req.headers['x-amz-content-sha256'] });
    if (!/^AWS4-HMAC-SHA256 Credential=AKIATEST\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/.test(a)) {
      res.writeHead(403); return res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
    }
    const u = new URL(req.url, 'http://x');
    const key = decodeURIComponent(u.pathname.replace(/^\/vsi-bucket\/?/, ''));
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      if (req.method === 'PUT') { files.set(key, Buffer.concat(chunks)); res.writeHead(200); return res.end(); }
      if (req.method === 'DELETE') { files.delete(key); res.writeHead(204); return res.end(); }
      if (req.method === 'GET') {
        const prefix = u.searchParams.get('prefix') || '';
        const keys = [...files.keys()].filter((k) => k.startsWith(prefix)).map((k) => `<Contents><Key>${k}</Key></Contents>`).join('');
        res.writeHead(200, { 'content-type': 'application/xml' });
        return res.end(`<ListBucketResult><IsTruncated>false</IsTruncated>${keys}</ListBucketResult>`);
      }
      res.writeHead(400); return res.end();
    });
  });
  srv.listen(port);
  return { srv, files, seen };
}

// ------------------------------------------------------------------ the test
fs.rmSync(ROOT, { recursive: true, force: true });
for (const n of ['a', 'b']) fs.mkdirSync(path.join(ROOT, n), { recursive: true });
for (const db of psql(`SELECT string_agg(datname, ' ') FROM pg_database WHERE datname LIKE 'bk\\_%'`).split(' ').filter(Boolean)) psql(`DROP DATABASE "${db}" WITH (FORCE)`);
psql('CREATE DATABASE bk_a');
psql('CREATE DATABASE bk_b');

const A = server('a', 8091, { SECRET_KEY: 'key-for-server-a-0123456789' });
const B = server('b', 8092, { SECRET_KEY: 'a-different-key-for-server-b-987' });
const dav = mockWebdav(8095);
const s3 = mockS3(8096);
A.start(); B.start();
try {
  await A.ready(); await B.ready();
  console.log('Server A: data, downloads, refusals');
  const a = client(A);
  await a('/api/auth/setup', { method: 'POST', body: { token: A.setupToken(), companyName: 'Harbour Labs', name: 'Host One', email: 'host@harbour.example', password: 'correct-horse-battery' } });
  await a('/api/auth/login', { method: 'POST', body: { email: 'host@harbour.example', password: 'correct-horse-battery' } });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
  const fd = new FormData(); fd.append('file', new Blob([png], { type: 'image/png' }), 'logo.png');
  const up = await a('/api/admin/uploads', { method: 'POST', form: fd });
  const s = await a('/api/admin/settings');
  await a('/api/admin/settings/branding', { method: 'PUT', body: { ...s.branding, logo: up.url } });
  await a('/api/admin/staff', { method: 'POST', body: { name: 'Rewi Tane', email: 'rewi@harbour.example', showOnKiosk: true, groupIds: [] } });
  ok(fs.existsSync(path.join(ROOT, 'a/uploads/public', path.basename(up.url))), 'test upload stored on server A');

  const site = await download(a, '/api/host/backup/download', path.join(ROOT, 'site.tgz'));
  const names = tarList(site.file);
  ok(/^vsi-backup-\d{4}-\d{2}-\d{2}-\d{6}\.tgz$/.test(site.name), `download is one .tgz (${site.name})`);
  ok(names.includes('manifest.json') && names.includes('database.dump') && names.some((n) => n.endsWith(path.basename(up.url))), 'it holds manifest, database snapshot and the uploaded file');
  const manifest = JSON.parse(execFileSync('tar', ['-xzOf', site.file, 'manifest.json']).toString());
  ok(manifest.app === 'vsi' && manifest.kind === 'site' && manifest.schema >= 6 && manifest.keyFingerprint && manifest.createdAt, 'manifest: app, schema, timestamp, key fingerprint');

  const biz = await download(a, '/api/host/backup/business/1', path.join(ROOT, 'biz.tgz'));
  const bizJson = JSON.parse(execFileSync('tar', ['-xzOf', biz.file, 'business.json']).toString());
  ok(/^vsi-business-harbour-labs-/.test(biz.name) && bizJson.tables.staff.some((x) => x.name === 'Rewi Tane'), 'one business backs up on its own');
  ok(!JSON.stringify(bizJson).includes('password_hash') && tarList(biz.file).some((n) => n.endsWith(path.basename(up.url))), 'business backup has its logo and no password hashes');

  const anon = client(A);
  await anon('/api/host/restore', { method: 'POST', form: restoreForm(site.file), expect: 401 });
  ok(true, 'restore refused when not signed in (accounts exist)');
  await a('/api/admin/users', { method: 'POST', body: { name: 'Biz Admin', email: 'biz@harbour.example', password: 'business-admin-pass' } });
  const bizAdmin = client(A);
  await bizAdmin('/api/auth/login', { method: 'POST', body: { email: 'biz@harbour.example', password: 'business-admin-pass' } });
  await bizAdmin('/api/host/restore', { method: 'POST', form: restoreForm(site.file), expect: 403 });
  await bizAdmin('/api/host/backup/download', { expect: 403 });
  ok(true, 'business admins can’t restore or download whole-site backups');

  fs.writeFileSync(path.join(ROOT, 'junk.tgz'), 'this is not a backup at all, just text');
  ok(/doesn’t look like a VSI backup/.test((await a('/api/host/restore', { method: 'POST', form: restoreForm(path.join(ROOT, 'junk.tgz')), expect: 400 })).error), 'junk file refused');
  fs.mkdirSync(path.join(ROOT, 'evil/inner'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'evil/escape.txt'), 'x');
  execFileSync('tar', ['-czPf', path.join(ROOT, 'evil.tgz'), '-C', path.join(ROOT, 'evil/inner'), '../escape.txt']);
  ok(tarList(path.join(ROOT, 'evil.tgz')).includes('../escape.txt'), '(made an archive with a ../ path)');
  ok(/doesn’t look like a VSI backup/.test((await a('/api/host/restore', { method: 'POST', form: restoreForm(path.join(ROOT, 'evil.tgz')), expect: 400 })).error), 'archive with ../ path refused');
  fs.mkdirSync(path.join(ROOT, 'newer'), { recursive: true });
  execFileSync('tar', ['-xzf', site.file, '-C', path.join(ROOT, 'newer'), 'manifest.json', 'database.dump']);
  fs.writeFileSync(path.join(ROOT, 'newer/manifest.json'), JSON.stringify({ ...manifest, schema: 999 }));
  execFileSync('tar', ['-czf', path.join(ROOT, 'newer.tgz'), '-C', path.join(ROOT, 'newer'), 'manifest.json', 'database.dump']);
  ok(/newer version of VSI/.test((await a('/api/host/restore', { method: 'POST', form: restoreForm(path.join(ROOT, 'newer.tgz')), expect: 400 })).error), 'backup from a newer version refused');
  ok(/one business/.test((await a('/api/host/restore', { method: 'POST', form: restoreForm(biz.file), expect: 400 })).error), 'single-business backup refused for a whole-site restore');
  ok(A.restarts === 0 && psql(`SELECT count(*) FROM pg_database WHERE datname LIKE 'bk_a_restore%'`) === '0', 'refusals changed nothing and left no staging database');

  console.log('Passphrase protection');
  await a('/api/host/backup/passphrase', { method: 'PUT', body: { passphrase: 'short' }, expect: 400 });
  await a('/api/host/backup/passphrase', { method: 'PUT', body: { passphrase: 'kia kaha harbour 2026' } });
  const enc = await download(a, '/api/host/backup/download', path.join(ROOT, 'site.tgz.enc'));
  ok(enc.name.endsWith('.tgz.enc') && fs.readFileSync(enc.file).subarray(0, 7).toString() === 'VSIBK1\n', 'protected download is .tgz.enc');
  const cfg = await a('/api/host/backup/config');
  ok(cfg.encrypted === true && !JSON.stringify(cfg).includes('kia kaha'), 'passphrase never sent back to the browser');
  ok(/passphrase/.test((await a('/api/host/restore', { method: 'POST', form: restoreForm(enc.file), expect: 400 })).error), 'encrypted backup with no passphrase: asks for it');
  ok(/doesn’t open/.test((await a('/api/host/restore', { method: 'POST', form: restoreForm(enc.file), headers: { 'X-Backup-Passphrase': encodeURIComponent('wrong pass phrase') }, expect: 400 })).error), 'wrong passphrase refused');
  const cut = path.join(ROOT, 'cut.tgz.enc');
  fs.writeFileSync(cut, fs.readFileSync(enc.file).subarray(0, fs.statSync(enc.file).size - 40));
  ok(/doesn’t open|damaged/.test((await a('/api/host/restore', { method: 'POST', form: restoreForm(cut), headers: { 'X-Backup-Passphrase': encodeURIComponent('kia kaha harbour 2026') }, expect: 400 })).error), 'cut-short encrypted file detected');

  console.log('Restore onto an empty server B (first-run path)');
  const b = client(B);
  ok((await b('/api/auth/status')).needsSetup === true, 'server B is brand new');
  await b('/api/host/restore', { method: 'POST', form: restoreForm(enc.file), headers: { 'X-Backup-Passphrase': encodeURIComponent('kia kaha harbour 2026') }, expect: 403 });
  ok(true, 'without the first-run setup token: refused');
  const r = await b('/api/host/restore', { method: 'POST', form: restoreForm(enc.file), headers: { 'X-Setup-Token': B.setupToken(), 'X-Backup-Passphrase': encodeURIComponent('kia kaha harbour 2026') } });
  ok(r.restarting && r.keyMismatch === true, 'right passphrase: staged, restarting (warns the SECRET_KEY differs)');
  for (let i = 0; i < 60 && B.restarts < 1; i++) await sleep(250);
  await B.ready();
  ok(B.restarts === 1, 'server B restarted itself');
  b.reset();
  ok((await b('/api/auth/status')).needsSetup === false, 'B now has accounts');
  await b('/api/auth/login', { method: 'POST', body: { email: 'host@harbour.example', password: 'correct-horse-battery' } });
  ok((await b('/api/admin/staff')).some((x) => x.name === 'Rewi Tane'), 'sign in works on B with A’s account, and the data is there');
  const img = await fetch(B.url + up.url);
  ok(img.ok && Buffer.from(await img.arrayBuffer()).equals(png), 'the uploaded file is back');
  const info = await b('/api/host/backup/info');
  ok(info.previous?.db?.startsWith('bk_b_prerestore_') && psql(`SELECT count(*) FROM pg_database WHERE datname = '${info.previous.db}'`) === '1', 'B’s previous (empty) data is kept');
  await b('/api/host/backup/previous', { method: 'DELETE' });
  ok(!(await b('/api/host/backup/info')).previous && psql(`SELECT count(*) FROM pg_database WHERE datname = '${info.previous.db}'`) === '0', '“Delete previous data” removes it');
  await client(B)('/api/host/restore', { method: 'POST', form: restoreForm(site.file), expect: 401 });
  ok(true, 'after restore, unauthenticated restore is refused again');

  console.log('Restore on a running server with data (A, unencrypted)');
  await a('/api/admin/staff', { method: 'POST', body: { name: 'Added After Backup', showOnKiosk: true, groupIds: [] } });
  const ra = await a('/api/host/restore', { method: 'POST', form: restoreForm(site.file) });
  ok(ra.restarting && ra.keyMismatch === false, 'staged (same key)');
  for (let i = 0; i < 60 && A.restarts < 1; i++) await sleep(250);
  await A.ready();
  a.reset();
  await a('/api/auth/login', { method: 'POST', body: { email: 'host@harbour.example', password: 'correct-horse-battery' } });
  const staffA = await a('/api/admin/staff');
  ok(staffA.some((x) => x.name === 'Rewi Tane') && !staffA.some((x) => x.name === 'Added After Backup'), 'A is back to the backup’s data');
  ok((await a('/api/host/backup/info')).previous?.db, 'A’s data from before the restore is kept');

  console.log('Destinations, pruning and the schedule (on A)');
  // Prefill: 15 old copies and a file that isn't ours.
  for (let d = 1; d <= 15; d++) dav.files.set(`vsi-backup-2020-01-${String(d).padStart(2, '0')}-030000.tgz`, Buffer.from('old'));
  dav.files.set('family-photos.zip', Buffer.from('not ours'));
  const bad = await a('/api/host/backup/destinations', { method: 'POST', body: { type: 'webdav', name: 'Nowhere', url: 'http://localhost:8099/dav/vsi', username: 'x', password: 'y' } });
  ok(/refused the connection/.test((await a(`/api/host/backup/destinations/${bad.id}/test`, { method: 'POST', expect: 422 })).error), 'connect-fail: clear message, HTTP 422');
  await a(`/api/host/backup/destinations/${bad.id}`, { method: 'DELETE' });
  const wrongPw = await a('/api/host/backup/destinations', { method: 'POST', body: { type: 'webdav', name: 'Wrong password', url: 'http://localhost:8095/dav/vsi', username: 'backup', password: 'nope' } });
  ok(/check the username/.test((await a(`/api/host/backup/destinations/${wrongPw.id}/test`, { method: 'POST', expect: 422 })).error), 'wrong password: says to check it');
  await a(`/api/host/backup/destinations/${wrongPw.id}`, { method: 'DELETE' });
  const davDest = await a('/api/host/backup/destinations', { method: 'POST', body: { type: 'webdav', name: 'Nextcloud', url: 'http://localhost:8095/dav/vsi', username: 'backup', password: 'app-pass' } });
  ok(/Connected/.test((await a(`/api/host/backup/destinations/${davDest.id}/test`, { method: 'POST' })).message), 'WebDAV test connects');
  const s3Dest = await a('/api/host/backup/destinations', { method: 'POST', body: { type: 's3', name: 'S3', endpoint: 'http://localhost:8096', region: 'us-east-1', bucket: 'vsi-bucket', prefix: 'nightly', accessKey: 'AKIATEST', secretKey: 'secret-test-key', pathStyle: true } });
  s3.files.set('nightly/vsi-backup-2019-05-05-030000.tgz', Buffer.from('old'));
  s3.files.set('nightly/keep-me.txt', Buffer.from('mine'));
  ok(!JSON.stringify(await a('/api/host/backup/config')).match(/app-pass|secret-test-key/), 'destination passwords and keys never sent back');
  await a('/api/host/backup/schedule', { method: 'PUT', body: { enabled: true, hour: 23, keep: 14 } });
  const run = await a('/api/host/backup/run', { method: 'POST', body: {} });
  ok(run.results.length === 3 && run.results.every((x) => x.ok), `Back up now: ${run.results.map((x) => `${x.name} ✓`).join(', ')}`);
  const davNames = [...dav.files.keys()].filter((n) => n.startsWith('vsi-backup-')).sort();
  ok(davNames.length === 14 && !davNames.includes('vsi-backup-2020-01-01-030000.tgz') && !davNames.includes('vsi-backup-2020-01-02-030000.tgz'), 'WebDAV pruned to the newest 14');
  ok(dav.files.has('family-photos.zip'), 'an unrelated file in the folder survives');
  ok([...s3.files.keys()].some((k) => /^nightly\/vsi-backup-20\d\d-/.test(k) && !k.includes('2019')) && s3.files.has('nightly/keep-me.txt'), 'S3: uploaded with signed requests; other files left alone');
  ok(s3.seen.every((x) => x.sha === 'UNSIGNED-PAYLOAD'), 'S3 uses UNSIGNED-PAYLOAD (streams the file)');
  const one = await a('/api/host/backup/run', { method: 'POST', body: { id: davDest.id } });
  ok(one.results.length === 1 && one.results[0].name === 'Nextcloud', '“Back up now” on one destination only');
  const view = await a('/api/host/backup/config');
  ok(view.destinations.find((d) => d.id === davDest.id).lastOk === true && /Saved vsi-backup-/.test(view.destinations.find((d) => d.id === davDest.id).lastMsg), 'last result shown per destination');
  const local = (await a('/api/host/backup/info')).local;
  ok(local.length >= 1, `copies kept on this server (${local.length})`);
  const dl = await a(`/api/host/backup/local/${local[0].name}`, { raw: true });
  ok((await dl.arrayBuffer()).byteLength === local[0].size, 'a copy on the server can be downloaded');
  await a('/api/host/backup/local/..%2F..%2Fetc%2Fpasswd', { expect: 404 });
  ok(true, 'download of anything else refused');

  // Scheduler: due at the current hour (server is UTC), not run yet today.
  const before = dav.files.size;
  const t0 = Date.now();
  await a('/api/host/backup/schedule', { method: 'PUT', body: { enabled: true, hour: new Date().getUTCHours(), keep: 14 } });
  let fired = false;
  for (let i = 0; i < 40 && !fired; i++) { await sleep(500); fired = (await a('/api/host/backup/config')).destinations.some((d) => d.id === davDest.id && d.lastAt && Date.parse(d.lastAt) > t0) && !((await a('/api/host/backup/info')).busy); }
  ok(fired, 'the schedule fires when the hour has passed and today hasn’t run');
  const cfgAfter = await a('/api/host/backup/config');
  ok(cfgAfter.schedule.lastDay, 'today is marked done');
  const count1 = [...dav.files.keys()].filter((n) => n.startsWith('vsi-backup-')).length;
  await sleep(4000);
  ok([...dav.files.keys()].filter((n) => n.startsWith('vsi-backup-')).length === count1 && dav.files.size >= before - 2, 'it doesn’t run again the same day');

  console.log('backup & restore OK');
} finally {
  A.stop(); B.stop(); dav.srv.close(); s3.srv.close();
}
