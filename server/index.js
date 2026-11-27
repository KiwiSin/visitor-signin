import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { config } from './config.js';
import { migrate, pool, waitForDb } from './db.js';
import adminRoutes from './routes/admin.js';
import authRoutes, { prepareSetup } from './routes/auth.js';
import kioskRoutes from './routes/kiosk.js';
import rollCallRoutes from './routes/rollcall.js';
import hostRoutes from './routes/host.js';
import phoneRoutes from './routes/phone.js';
import backupRoutes from './routes/backup.js';
import { startScheduler } from './backup/service.js';
import { applyPendingRestore } from './restore.js';
import { startWorker } from './worker.js';

export async function buildApp({ logger = true } = {}) {
  const app = Fastify({
    logger: logger ? { level: process.env.LOG_LEVEL || 'info' } : false,
    trustProxy: config.trustProxy,
    bodyLimit: 2 * 1024 * 1024, // signatures + CSV imports
    // Pages for a business live under /b/<slug>/; their API calls go to /api/b/<slug>/…
    // Strip the prefix here and remember the business for this request.
    rewriteUrl(req) {
      delete req.headers['x-vs-business']; // only ever set from the address, never by the client
      const m = /^\/api\/b\/([a-z0-9-]{1,48})(\/.*)$/.exec(req.url);
      if (!m) return req.url;
      req.headers['x-vs-business'] = m[1];
      return `/api${m[2]}`;
    },
  });

  await app.register(cookie, { secret: config.secretKey });
  await app.register(multipart, { limits: { fileSize: 8 * 1024 * 1024, files: 1 } });

  // Basic security headers for every response.
  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    // Other sites see only our address (no paths or links); OpenStreetMap's map tiles require it.
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('X-Frame-Options', 'SAMEORIGIN');
    return payload;
  });

  app.setErrorHandler((err, request, reply) => {
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) request.log.error(err);
    reply.code(status).send({ error: status >= 500 ? 'Something went wrong on the server. Please try again.' : err.message });
  });

  await app.register(authRoutes);
  await app.register(kioskRoutes);
  await app.register(adminRoutes);
  await app.register(rollCallRoutes);
  await app.register(hostRoutes);
  await app.register(phoneRoutes);
  await app.register(backupRoutes);

  // Uploaded logos and wallpapers (signatures live in a private folder and are never served here).
  const publicUploads = path.join(config.uploadDir, 'public');
  fs.mkdirSync(publicUploads, { recursive: true });
  fs.mkdirSync(path.join(config.uploadDir, 'private'), { recursive: true });
  await app.register(fastifyStatic, {
    root: publicUploads,
    prefix: '/uploads/',
    decorateReply: false,
    maxAge: '7d',
  });

  // The built web app (kiosk, admin). Unknown non-API paths fall back to index.html.
  const hasWeb = fs.existsSync(path.join(config.webDist, 'index.html'));
  if (hasWeb) {
    await app.register(fastifyStatic, {
      root: config.webDist,
      prefix: '/',
      index: false, // "/" is decided below: product page or the app
      setHeaders(res, filePath) {
        if (filePath.endsWith('index.html') || filePath.endsWith('sw.js') || filePath.endsWith('.webmanifest')) {
          res.setHeader('Cache-Control', 'no-cache');
        } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    });
  }
  // "/": the product landing page on the main domain; the app (→ Admin) on a business's own subdomain.
  if (hasWeb) {
    app.get('/', (request, reply) => {
      reply.header('Cache-Control', 'no-cache');
      const host = String(request.hostname || '').split(':')[0].toLowerCase();
      const onBusinessSubdomain = config.baseDomain && host.endsWith(`.${config.baseDomain}`) && host !== `www.${config.baseDomain}`;
      const landing = config.landingPage && !onBusinessSubdomain && fs.existsSync(path.join(config.webDist, 'landing.html'));
      return reply.sendFile(landing ? 'landing.html' : 'index.html', config.webDist);
    });
  }
  app.setNotFoundHandler((request, reply) => {
    if (request.method === 'GET' && !request.url.startsWith('/api/') && !request.url.startsWith('/uploads/') && hasWeb) {
      reply.header('Cache-Control', 'no-cache');
      const page = pageHead(request.url);
      if (!page) return reply.sendFile('index.html', config.webDist);
      return reply.type('text/html; charset=utf-8').send(withHead(fs.readFileSync(path.join(config.webDist, 'index.html'), 'utf8'), page));
    }
    return reply.code(404).send({ error: 'Not found' });
  });

  return app;
}

/**
 * Phones read the home-screen details (manifest, icon, name) as the page loads, so the staff app and the
 * roll call get their own from the server, not the reception iPad's.
 */
export function pageHead(url) {
  const u = new URL(url, 'http://x');
  const m = /^(\/b\/([a-z0-9-]{1,48}))?\/(me|rollcall)\/?$/.exec(u.pathname);
  if (!m) return null;
  const api = m[2] ? `/api/b/${m[2]}/public/manifest/` : '/api/public/manifest/';
  if (m[3] === 'rollcall') return { manifest: `${api}rollcall`, title: 'Roll call', icon: '/icons/rollcall-touch-icon.png', theme: '#B91C1C' };
  const invite = u.searchParams.get('invite');
  const q = invite && /^[A-Za-z0-9_-]{10,100}$/.test(invite) ? `?invite=${invite}` : '';
  return { manifest: `${api}me${q}`, title: 'Sign in', icon: '/icons/apple-touch-icon.png' };
}

export function withHead(html, page) {
  let out = html
    .replace(/<link rel="manifest" href="[^"]*"/, `<link rel="manifest" href="${page.manifest}"`)
    .replace(/<meta name="apple-mobile-web-app-title" content="[^"]*"/, `<meta name="apple-mobile-web-app-title" content="${page.title}"`)
    .replace(/<link rel="apple-touch-icon" href="[^"]*"/, `<link rel="apple-touch-icon" href="${page.icon}"`)
    .replace(/<title>[^<]*<\/title>/, `<title>${page.title}</title>`);
  if (page.theme) out = out.replace(/<meta name="theme-color" content="[^"]*"/, `<meta name="theme-color" content="${page.theme}"`);
  return out;
}

async function main() {
  const app = await buildApp();
  // A restore staged from the Host console is swapped in here, before anything opens the database.
  await applyPendingRestore(app.log);
  await waitForDb(app.log);
  await migrate(app.log);
  await prepareSetup(app.log);
  const stopWorker = startWorker(app.log);
  const stopBackups = startScheduler(app.log);

  const shutdown = async (signal) => {
    app.log.info(`${signal} received, shutting down`);
    stopWorker();
    stopBackups();
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await app.listen({ port: config.port, host: config.host });
  app.log.info(`Visitor Sign-In running on ${config.appUrl}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
