// Where backup files go: this server's own folder, WebDAV (Nextcloud), S3-compatible storage, Google Drive.
// Each destination can put a file, list our backup files, and delete one. Pruning only ever touches
// names that match our own pattern (isBackupName), so anything else in the folder is left alone.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { isBackupName } from './names.js';

export class RemoteError extends Error {}

/** Small HTTP helper that can stream a file as the request body (http and https). */
export function send(url, o) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'http:' ? http : https;
    const headers = { ...o.headers };
    if (o.body !== undefined) headers['content-length'] = Buffer.byteLength(o.body);
    const req = lib.request(u, { method: o.method, headers, timeout: o.timeoutMs ?? 30 * 60_000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => { if (chunks.length < 400) chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('timeout', () => req.destroy(new Error('The connection timed out.')));
    req.on('error', (e) => reject(new RemoteError(
      e?.code === 'ENOTFOUND' ? `Couldn’t find ${u.hostname}.`
        : e?.code === 'ECONNREFUSED' ? `${u.host} refused the connection.`
          : e?.code === 'CERT_HAS_EXPIRED' || /certificate/i.test(e?.message || '') ? `${u.host} has a certificate problem: ${e.message}`
            : e.message,
    )));
    if (o.file) fs.createReadStream(o.file).on('error', reject).pipe(req);
    else req.end(o.body);
  });
}

const fail = (what, r) => {
  const hint = r.status === 401 || r.status === 403 ? ' (check the username, password or key)'
    : r.status === 404 ? ' (check the address, bucket or folder)'
      : r.status === 507 ? ' (the storage is full)' : '';
  return new RemoteError(`${what} failed: HTTP ${r.status}${hint}.`);
};

// ---------- This server (a folder in the app's data volume) ----------
export function local(dir) {
  return {
    async put(name, file) {
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(file, path.join(dir, `.${name}.part`));
      fs.renameSync(path.join(dir, `.${name}.part`), path.join(dir, name));
    },
    async list() {
      try { return fs.readdirSync(dir).filter(isBackupName); } catch { return []; }
    },
    async remove(name) {
      if (isBackupName(name)) fs.rmSync(path.join(dir, name), { force: true });
    },
  };
}

// ---------- WebDAV (Nextcloud, ownCloud, many NAS boxes) ----------
export function webdav(c) {
  const base = c.url.replace(/\/+$/, '');
  const auth = { authorization: 'Basic ' + Buffer.from(`${c.username}:${c.password}`).toString('base64') };
  const at = (name = '') => `${base}/${name ? encodeURIComponent(name) : ''}`;
  let ready = false;
  const ensureFolder = async () => {
    if (ready) return;
    // Create each missing folder along the path; "already exists" (405) is fine.
    const u = new URL(base);
    const parts = u.pathname.split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i++) {
      const p = `${u.origin}/${parts.slice(0, i).join('/')}/`;
      const r = await send(p, { method: 'MKCOL', headers: auth, timeoutMs: 30_000 });
      if (![201, 405, 301, 302, 409, 403].includes(r.status) && i === parts.length) throw fail('Creating the folder', r);
      if ((r.status === 401) && i === parts.length) throw fail('Signing in', r);
    }
    ready = true;
  };
  return {
    async put(name, file, size) {
      await ensureFolder();
      const r = await send(at(name), { method: 'PUT', headers: { ...auth, 'content-length': size, 'content-type': 'application/octet-stream' }, file });
      if (r.status < 200 || r.status >= 300) throw fail('Uploading', r);
    },
    async list() {
      await ensureFolder();
      const r = await send(at(), {
        method: 'PROPFIND',
        headers: { ...auth, depth: '1', 'content-type': 'application/xml' },
        body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/></d:prop></d:propfind>',
        timeoutMs: 60_000,
      });
      if (r.status !== 207) throw fail('Listing the folder', r);
      const names = [...r.body.matchAll(/<(?:\w+:)?href>([^<]+)<\/(?:\w+:)?href>/gi)]
        .map((m) => decodeURIComponent(m[1].replace(/\/+$/, '').split('/').pop() ?? ''));
      return names.filter(isBackupName);
    },
    async remove(name) {
      const r = await send(at(name), { method: 'DELETE', headers: auth, timeoutMs: 60_000 });
      if (r.status >= 300 && r.status !== 404) throw fail('Deleting an old copy', r);
    },
  };
}

// ---------- S3-compatible (AWS S3, Backblaze B2, Wasabi, MinIO, Cloudflare R2 …) ----------
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/** AWS Signature V4 for a request whose payload is not hashed (UNSIGNED-PAYLOAD), so files can stream. */
export function signV4(o) {
  const d = (o.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = d.slice(0, 8);
  const headers = { host: o.url.host, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'x-amz-date': d, ...o.extra };
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const canonHeaders = names.map((h) => `${h}:${String(headers[h]).trim()}\n`).join('');
  const p = o.url.pathname.split('/').map((s) => enc(decodeURIComponent(s))).join('/');
  const qs = [...o.url.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [o.method, p, qs, canonHeaders, names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
  const scope = `${day}/${o.region}/s3/aws4_request`;
  const sts = ['AWS4-HMAC-SHA256', d, scope, hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac('AWS4' + o.secretKey, day), o.region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(sts).digest('hex');
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

export function s3(c) {
  const endpoint = new URL(/^https?:\/\//.test(c.endpoint) ? c.endpoint : `https://${c.endpoint}`);
  const prefix = (c.prefix || '').replace(/^\/+|\/+$/g, '');
  const keyOf = (name) => (prefix ? `${prefix}/` : '') + name;
  const urlFor = (key, q) => {
    const u = new URL(endpoint.toString());
    if (c.pathStyle) u.pathname = `/${c.bucket}/${key}`.replace(/\/+/g, '/');
    else { u.hostname = `${c.bucket}.${endpoint.hostname}`; u.pathname = `/${key}`; }
    for (const [k, v] of Object.entries(q ?? {})) u.searchParams.set(k, v);
    return u;
  };
  const req = (method, u, extra) => {
    const h = signV4({ method, url: u, region: c.region, accessKey: c.accessKey, secretKey: c.secretKey });
    return send(u.toString(), {
      method,
      headers: { ...h, ...(extra?.size !== undefined ? { 'content-length': extra.size } : {}) },
      file: extra?.file,
      timeoutMs: extra?.file ? undefined : 60_000,
    });
  };
  return {
    async put(name, file, size) {
      const r = await req('PUT', urlFor(keyOf(name)), { file, size });
      if (r.status < 200 || r.status >= 300) throw fail('Uploading', r);
    },
    async list() {
      const out = [];
      let token;
      do {
        const r = await req('GET', urlFor('', { 'list-type': '2', prefix: prefix ? `${prefix}/` : '', ...(token ? { 'continuation-token': token } : {}) }));
        if (r.status !== 200) throw fail('Listing the bucket', r);
        for (const m of r.body.matchAll(/<Key>([^<]+)<\/Key>/g)) out.push(m[1].replace(/&amp;/g, '&').split('/').pop() ?? '');
        token = /<IsTruncated>true<\/IsTruncated>/.test(r.body) ? r.body.match(/<NextContinuationToken>([^<]+)</)?.[1] : undefined;
      } while (token);
      return out.filter(isBackupName);
    },
    async remove(name) {
      const r = await req('DELETE', urlFor(keyOf(name)));
      if (r.status >= 300 && r.status !== 404) throw fail('Deleting an old copy', r);
    },
  };
}

// ---------- Google Drive (scope drive.file: only files this app created) ----------
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
export function drive(c) {
  let token = null;
  const access = async () => {
    if (token && token.exp > Date.now() + 60_000) return token.v;
    const r = await send(GOOGLE_TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, refresh_token: c.refreshToken, grant_type: 'refresh_token' }).toString(),
      timeoutMs: 30_000,
    });
    const j = JSON.parse(r.body || '{}');
    if (r.status !== 200 || !j.access_token) {
      throw new RemoteError(j.error === 'invalid_grant'
        ? 'Google has ended the connection (for example the consent screen is still in “Testing”, or access was removed). Connect Google Drive again.'
        : `Google sign-in failed: ${j.error_description ?? j.error ?? r.status}`);
    }
    token = { v: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
    return token.v;
  };
  const api = async (method, url, body) => {
    const r = await send(url, { method, headers: { authorization: `Bearer ${await access()}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, timeoutMs: 60_000 });
    if (r.status >= 300) {
      let msg = `HTTP ${r.status}`;
      try { msg = JSON.parse(r.body).error.message; } catch { /* keep the status */ }
      throw new RemoteError(`Google Drive said: ${msg}`);
    }
    return r.body ? JSON.parse(r.body) : {};
  };
  const idsByName = async (name) => {
    const q = `'${c.folderId}' in parents and name = '${name.replace(/'/g, "\\'")}' and trashed = false`;
    return ((await api('GET', `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=10`)).files ?? []).map((f) => f.id);
  };
  return {
    async put(name, file, size) {
      const start = await send('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id', {
        method: 'POST',
        headers: { authorization: `Bearer ${await access()}`, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': 'application/octet-stream', 'x-upload-content-length': size },
        body: JSON.stringify({ name, parents: [c.folderId] }),
        timeoutMs: 60_000,
      });
      const loc = start.headers.location;
      if (start.status !== 200 || !loc) throw new RemoteError(`Google Drive refused the upload (HTTP ${start.status}).`);
      const r = await send(loc, { method: 'PUT', headers: { 'content-length': size, 'content-type': 'application/octet-stream' }, file });
      if (r.status < 200 || r.status >= 300) throw new RemoteError(`Google Drive upload failed (HTTP ${r.status}).`);
    },
    async list() {
      const q = `'${c.folderId}' in parents and trashed = false`;
      const out = [];
      let page = '';
      do {
        const j = await api('GET', `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(name)&pageSize=200${page}`);
        out.push(...(j.files ?? []).map((f) => f.name));
        page = j.nextPageToken ? `&pageToken=${encodeURIComponent(j.nextPageToken)}` : '';
      } while (page);
      return out.filter(isBackupName);
    },
    async remove(name) {
      for (const id of await idsByName(name)) await api('DELETE', `https://www.googleapis.com/drive/v3/files/${id}`);
    },
  };
}

export async function exchangeGoogleCode({ clientId, clientSecret, code, redirectUri }) {
  const r = await send(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }).toString(),
    timeoutMs: 30_000,
  });
  return JSON.parse(r.body || '{}');
}

export async function createDriveFolder(clientId, clientSecret, refreshToken) {
  const t = await send(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }).toString(),
  });
  const accessToken = JSON.parse(t.body || '{}').access_token;
  if (!accessToken) throw new RemoteError('Google sign-in failed.');
  const r = await send('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'VSI backups', mimeType: 'application/vnd.google-apps.folder' }),
  });
  const id = JSON.parse(r.body || '{}').id;
  if (!id) throw new RemoteError('Couldn’t create the backup folder in Google Drive.');
  return id;
}
