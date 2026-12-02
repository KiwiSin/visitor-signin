// Host Admin console: the businesses on this platform.
import { audit, requireHost, SESSION_COOKIE } from '../auth.js';
import { businessUrl, createBusiness, freeSlug, PLANS, slugify, validSlug } from '../business.js';
import { many, one, query, tx } from '../db.js';
import { encrypt, hashPassword, randomToken, sha256, verifyPassword } from '../security.js';
import { getPlatformEmail, getPlatformSettings, savePlatformEmail, savePlatformSetting } from '../settings.js';
import { sendMail } from '../mailer.js';
import { testEmail } from '../templates.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const bad = (reply, error) => reply.code(400).send({ error });
const SETUP_DAYS = 14;

async function newSetupLink(business) {
  const token = randomToken(24);
  await query(`UPDATE businesses SET setup_token_hash = $2, setup_expires = now() + ($3 || ' days')::interval WHERE id = $1`,
    [business.id, sha256(token), String(SETUP_DAYS)]);
  return `${businessUrl(business, '/setup')}?token=${token}`;
}

export default async function hostRoutes(app) {
  app.register(async (h) => {
    h.addHook('preHandler', requireHost);

    h.get('/api/host/businesses', async () => {
      const rows = await many(
        `SELECT b.id, b.slug, b.name, b.status, b.plan, b.created_at, b.setup_expires,
                (b.setup_token_hash IS NOT NULL AND b.setup_expires > now()) AS setup_pending,
                (SELECT count(*)::int FROM admin_users u WHERE u.business_id = b.id) AS admins,
                (SELECT count(*)::int FROM staff s WHERE s.business_id = b.id AND s.active) AS staff,
                (SELECT count(*)::int FROM kiosks k WHERE k.business_id = b.id AND k.token_hash IS NOT NULL) AS tablets,
                (SELECT count(*)::int FROM visits v WHERE v.business_id = b.id AND v.signed_in_at > now() - interval '30 days') AS visits_30d,
                (SELECT max(v.signed_in_at) FROM visits v WHERE v.business_id = b.id) AS last_visit
           FROM businesses b ORDER BY b.name`,
      );
      return rows.map((b) => ({ ...b, adminUrl: businessUrl(b, '/admin'), kioskUrl: businessUrl(b, '/kiosk') }));
    });

    // Suggest a web address while the Host Admin types a name.
    h.get('/api/host/slug', async (request) => {
      const name = str(request.query.name, 80);
      return { slug: name ? await freeSlug(name) : '' };
    });

    h.post('/api/host/businesses', async (request, reply) => {
      const name = str(request.body?.name, 80);
      if (!name) return bad(reply, 'Enter the company name.');
      let slug = str(request.body?.slug, 48).toLowerCase();
      if (slug) {
        slug = slugify(slug);
        if (!validSlug(slug)) return bad(reply, 'Use only letters, numbers and dashes for the web address.');
        if (await one('SELECT 1 FROM businesses WHERE slug = $1', [slug])) return bad(reply, `The web address "${slug}" is already taken.`);
      }
      const plan = PLANS.includes(request.body?.plan) ? request.body.plan : 'visitor';
      const business = await createBusiness({ name, slug: slug || null, plan });
      const setupUrl = await newSetupLink(business);
      await audit(request.user.id, 'host.business.create', { id: business.id, slug: business.slug, plan });
      return { business, setupUrl, adminUrl: businessUrl(business, '/admin') };
    });

    h.post('/api/host/businesses/:id/setup-link', async (request, reply) => {
      const b = await one('SELECT id, slug, name FROM businesses WHERE id = $1', [Number(request.params.id)]);
      if (!b) return reply.code(404).send({ error: 'Business not found.' });
      const setupUrl = await newSetupLink(b);
      await audit(request.user.id, 'host.business.setup_link', { id: b.id });
      return { setupUrl, expiresInDays: SETUP_DAYS };
    });

    h.put('/api/host/businesses/:id', async (request, reply) => {
      const id = Number(request.params.id);
      const b = await one('SELECT * FROM businesses WHERE id = $1', [id]);
      if (!b) return reply.code(404).send({ error: 'Business not found.' });
      const name = str(request.body?.name, 80) || b.name;
      const status = ['active', 'suspended'].includes(request.body?.status) ? request.body.status : b.status;
      let slug = b.slug;
      if (request.body?.slug !== undefined && str(request.body.slug, 48).toLowerCase() !== b.slug) {
        slug = slugify(str(request.body.slug, 48));
        if (!validSlug(slug)) return bad(reply, 'Use only letters, numbers and dashes for the web address.');
        if (await one('SELECT 1 FROM businesses WHERE slug = $1 AND id <> $2', [slug, id])) return bad(reply, `The web address "${slug}" is already taken.`);
      }
      const plan = PLANS.includes(request.body?.plan) ? request.body.plan : b.plan;
      await tx(async (c) => {
        await c.query('UPDATE businesses SET name = $2, slug = $3, status = $4, plan = $5 WHERE id = $1', [id, name, slug, status, plan]);
        if (plan === 'visitor' && b.plan !== 'visitor') {
          // Moving down to Visitor: nobody is left showing as "in", so roll calls and the dashboard are right.
          // Phone links are kept (they just stop working) so moving back to Site needs no new links.
          await c.query(`INSERT INTO staff_presence (staff_id, state, changed_by, business_id)
                         SELECT id, 'out', 'Plan changed to Visitor', business_id FROM staff WHERE business_id = $1 AND presence = 'in'`, [id]);
          await c.query(`UPDATE staff SET presence = 'out', presence_at = now() WHERE business_id = $1 AND presence = 'in'`, [id]);
        }
      });
      await audit(request.user.id, 'host.business.update', { id, name, slug, status, plan });
      return one('SELECT id, slug, name, status, plan FROM businesses WHERE id = $1', [id]);
    });

    h.delete('/api/host/businesses/:id', async (request, reply) => {
      const id = Number(request.params.id);
      const b = await one('SELECT id, slug FROM businesses WHERE id = $1', [id]);
      if (!b) return reply.code(404).send({ error: 'Business not found.' });
      if (str(request.body?.confirm, 60) !== b.slug) return bad(reply, `Type ${b.slug} to confirm.`);
      const { n } = await one('SELECT count(*)::int AS n FROM businesses');
      if (n <= 1) return bad(reply, 'You can’t delete the only business. Create another one first.');
      await tx(async (c) => {
        // Host Admins attached to this business keep their accounts.
        await c.query('UPDATE admin_users SET business_id = NULL WHERE business_id = $1 AND is_host', [id]);
        await c.query('DELETE FROM businesses WHERE id = $1', [id]);
      });
      await audit(request.user.id, 'host.business.delete', { id, slug: b.slug });
      return { ok: true };
    });

    // ---- Platform email: the one mail server every business sends through ----
    const safeEmail = ({ passEnc, ...e }) => ({ ...e, hasPassword: !!passEnc });
    h.get('/api/host/email', async () => safeEmail(await getPlatformEmail()));
    h.put('/api/host/email', async (request, reply) => {
      const b = request.body || {};
      const current = await getPlatformEmail();
      const method = ['none', 'relay', 'smtp'].includes(b.method) ? b.method : 'none';
      const from = str(b.from, 160);
      if (method !== 'none' && !str(b.host)) return bad(reply, 'Enter the mail server name or IP address.');
      if (method !== 'none' && !EMAIL_RE.test(from)) return bad(reply, 'Enter the default "Send from" address, e.g. visitor@vsi.nz.');
      if (from && !EMAIL_RE.test(from)) return bad(reply, '"Send from" isn’t a valid email address.');
      const next = {
        method,
        host: str(b.host, 200),
        port: Number(b.port) || (method === 'relay' ? 25 : 587),
        security: ['none', 'starttls', 'tls'].includes(b.security) ? b.security : 'none',
        allowSelfSigned: !!b.allowSelfSigned,
        user: str(b.user, 160),
        passEnc: b.clearPassword ? '' : (typeof b.password === 'string' && b.password !== '' ? encrypt(b.password) : current.passEnc),
        from,
        fromName: str(b.fromName, 80) || 'VSI',
      };
      await savePlatformEmail(next);
      await audit(request.user.id, 'host.email', { method, host: next.host });
      return safeEmail(next);
    });
    h.post('/api/host/email/test', async (request, reply) => {
      const to = str(request.body?.to, 160);
      if (!EMAIL_RE.test(to)) return bad(reply, 'Enter the address to send the test to.');
      try {
        await sendMail(await getPlatformEmail(), { to, ...testEmail({ appName: 'VSI', companyName: 'all businesses on this platform' }) });
        return { ok: true };
      } catch (err) {
        return reply.code(422).send({ error: `Couldn’t send: ${err.message}` });
      }
    });

    // ---- Defaults new businesses start with ----
    h.get('/api/host/settings', async () => getPlatformSettings());

    h.put('/api/host/settings', async (request, reply) => {
      const b = request.body || {};
      if (typeof b.defaultSafetyText === 'string') {
        const text = b.defaultSafetyText.trim().slice(0, 8000);
        if (!text) return bad(reply, 'The default Health & Safety text can’t be empty.');
        await savePlatformSetting('defaultSafetyText', text);
      }
      if (Array.isArray(b.defaultQuestions)) {
        const qs = b.defaultQuestions.map((q) => ({ text: str(q.text, 200), flag_answer: q.flag_answer === 'no' ? 'no' : 'yes' })).filter((q) => q.text).slice(0, 20);
        await savePlatformSetting('defaultQuestions', qs);
      }
      await audit(request.user.id, 'host.settings');
      return getPlatformSettings();
    });

    // ---- My account (the signed-in Host Admin) ----
    h.get('/api/host/me', async (request) => {
      const me = await one('SELECT id, name, email, business_id, last_login_at FROM admin_users WHERE id = $1', [request.user.id]);
      const links = await many(`SELECT l.business_id, l.contact FROM admin_business_links l WHERE l.admin_id = $1`, [request.user.id]);
      return { ...me, links };
    });

    h.put('/api/host/me', async (request, reply) => {
      const name = str(request.body?.name, 120);
      const email = String(request.body?.email || '').trim().toLowerCase();
      if (!name || !EMAIL_RE.test(email)) return bad(reply, 'Enter your name and a valid email.');
      const cur = await one('SELECT email, password_hash FROM admin_users WHERE id = $1', [request.user.id]);
      // Changing the sign-in email needs the current password.
      if (email !== cur.email && !(await verifyPassword(String(request.body?.current || ''), cur.password_hash))) {
        return bad(reply, 'Enter your current password to change your email.');
      }
      try {
        await query('UPDATE admin_users SET name = $2, email = $3 WHERE id = $1', [request.user.id, name, email]);
      } catch (e) {
        if (e.code === '23505') return bad(reply, 'That email already has an account.');
        throw e;
      }
      await audit(request.user.id, 'host.me.update', { emailChanged: email !== cur.email });
      return { ok: true, name, email };
    });

    h.put('/api/host/me/password', async (request, reply) => {
      const { current, password } = request.body || {};
      const u = await one('SELECT password_hash FROM admin_users WHERE id = $1', [request.user.id]);
      if (!(await verifyPassword(String(current || ''), u.password_hash))) return bad(reply, 'Your current password is wrong.');
      if (!password || String(password).length < 10) return bad(reply, 'Use a password of at least 10 characters.');
      await query('UPDATE admin_users SET password_hash = $2 WHERE id = $1', [request.user.id, await hashPassword(String(password))]);
      // Sign out everywhere else; keep this session.
      await query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [request.user.id, sha256(request.cookies[SESSION_COOKIE] || '')]);
      await audit(request.user.id, 'host.me.password');
      return { ok: true };
    });

    // "Also admin of": businesses this admin looks after as business manager / point of contact.
    h.put('/api/host/admins/:id/links', async (request, reply) => {
      const id = Number(request.params.id);
      const admin = await one('SELECT id FROM admin_users WHERE id = $1', [id]);
      if (!admin) return reply.code(404).send({ error: 'Admin not found.' });
      const links = (Array.isArray(request.body?.links) ? request.body.links : [])
        .map((l) => ({ business_id: Number(l.business_id), contact: l.contact !== false }))
        .filter((l) => Number.isInteger(l.business_id));
      await tx(async (c) => {
        await c.query('DELETE FROM admin_business_links WHERE admin_id = $1', [id]);
        for (const l of links) {
          await c.query(`INSERT INTO admin_business_links (admin_id, business_id, contact) SELECT $1, id, $3 FROM businesses WHERE id = $2
                         ON CONFLICT DO NOTHING`, [id, l.business_id, l.contact]);
        }
      });
      await audit(request.user.id, 'host.admin.links', { id, links: links.length });
      return many('SELECT business_id, contact FROM admin_business_links WHERE admin_id = $1', [id]);
    });

    // ---- Host Admin accounts ----
    h.get('/api/host/admins', async () => many(
      `SELECT u.id, u.name, u.email, u.last_login_at, b.name AS business,
              coalesce((SELECT json_agg(json_build_object('business_id', l.business_id, 'contact', l.contact, 'name', lb.name) ORDER BY lb.name)
                          FROM admin_business_links l JOIN businesses lb ON lb.id = l.business_id WHERE l.admin_id = u.id), '[]') AS links
         FROM admin_users u LEFT JOIN businesses b ON b.id = u.business_id
        WHERE u.is_host ORDER BY u.name`,
    ));

    h.post('/api/host/admins', async (request, reply) => {
      const { name, email, password } = request.body || {};
      if (!str(name) || !EMAIL_RE.test(email || '')) return bad(reply, 'Enter a name and a valid email.');
      if (!password || password.length < 10) return bad(reply, 'Use a password of at least 10 characters.');
      try {
        const row = await one('INSERT INTO admin_users (name, email, password_hash, is_host) VALUES ($1, lower($2), $3, true) RETURNING id, name, email',
          [str(name, 120), String(email).trim(), await hashPassword(password)]);
        await audit(request.user.id, 'host.admin.add', { id: row.id });
        return row;
      } catch (e) {
        if (e.code === '23505') return bad(reply, 'That email already has an account.');
        throw e;
      }
    });

    h.delete('/api/host/admins/:id', async (request, reply) => {
      const id = Number(request.params.id);
      if (id === request.user.id) return bad(reply, 'You can’t remove your own Host Admin access.');
      const { n } = await one('SELECT count(*)::int AS n FROM admin_users WHERE is_host');
      if (n <= 1) return bad(reply, 'There must be at least one Host Admin.');
      // Someone who is also a business admin keeps that; otherwise the account is removed.
      await query('UPDATE admin_users SET is_host = false WHERE id = $1 AND business_id IS NOT NULL', [id]);
      await query('DELETE FROM admin_users WHERE id = $1 AND business_id IS NULL', [id]);
      await audit(request.user.id, 'host.admin.remove', { id });
      return { ok: true };
    });
  });
}
