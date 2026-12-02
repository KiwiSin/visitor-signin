// Platform email: one mail server for every business (Host console › Email).
// Run after scripts/smoke-test.mjs:  node scripts/platform-email-test.mjs http://localhost:8080
// Starts its own SMTP catcher on port 2526 to check who each email is from.
import net from 'node:net';

const base = process.argv[2] || 'http://localhost:8080';
const ok = (cond, msg) => { if (!cond) throw new Error(`FAILED: ${msg}`); console.log(`  ✓ ${msg}`); };
const caught = [];
const sink = net.createServer((c) => {
  let data = null;
  c.write('220 catcher\r\n');
  c.on('data', (b) => {
    for (const line of b.toString().split('\r\n')) {
      if (data !== null) { if (line === '.') { caught.push(data); data = null; c.write('250 ok\r\n'); } else data += `${line}\n`; continue; }
      if (!line) continue;
      const cmd = line.slice(0, 4).toUpperCase();
      if (cmd === 'EHLO' || cmd === 'HELO') c.write('250-catcher\r\n250 OK\r\n');
      else if (cmd === 'DATA') { data = ''; c.write('354 go\r\n'); } else if (cmd === 'QUIT') { c.write('221 bye\r\n'); c.end(); } else c.write('250 ok\r\n');
    }
  });
}).listen(2526);
const header = (msg, name) => (msg.match(new RegExp(`^${name}: (.*)$`, 'mi')) || [])[1] || '';
const waitMail = async (n) => { for (let i = 0; i < 50 && caught.length < n; i++) await new Promise((r) => setTimeout(r, 100)); return caught[n - 1]; };

function client() {
  let cookie = '';
  return async (path, { method = 'GET', body, expect = 200 } = {}) => {
    const res = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    if (res.status !== expect) throw new Error(`${method} ${path} → ${res.status} (expected ${expect}): ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };
}
const host = client();
const login = await host('/api/auth/login', { method: 'POST', body: { email: 'admin@acme.co.nz', password: 'correct-horse-battery' } });
const A = `/api/b/${login.businessSlug}/admin`;

console.log('Before: a business with its own server keeps it');
ok((await host('/api/host/email')).method === 'none', 'platform email starts off');
ok((await host(`${A}/email/status`)).mode === 'own', 'business that set up its own server earlier still uses it');

console.log('Host sets the shared relay');
await host('/api/host/email', { method: 'PUT', body: { method: 'relay', host: 'localhost', port: 2526, security: 'none', allowSelfSigned: true }, expect: 400 });
ok(true, 'a default Send from address is required');
const saved = await host('/api/host/email', { method: 'PUT', body: { method: 'relay', host: 'localhost', port: 2526, security: 'none', allowSelfSigned: true, from: 'visitor@vsi.nz', fromName: 'VSI' } });
ok(saved.host === 'localhost' && !('passEnc' in saved), 'saved (no secrets sent back)');
await host('/api/host/email/test', { method: 'POST', body: { to: 'me@vsi.nz' } });
ok(header(await waitMail(1), 'From').includes('visitor@vsi.nz'), 'Host test email sent through the relay');

console.log('The business only sets who it is from');
const st = await host(`${A}/email/status`);
ok(st.mode === 'platform' && st.defaultFrom === 'visitor@vsi.nz', 'business is told emails are sent for it');
await host(`${A}/settings/email`, { method: 'PUT', body: { fromName: 'Acme Reception', replyTo: 'reception@acme.co.nz', from: '' } });
await host(`${A}/email/test`, { method: 'POST', body: { to: 'jane@acme.co.nz' } });
const m2 = await waitMail(2);
ok(/Acme Reception/.test(header(m2, 'From')) && header(m2, 'From').includes('visitor@vsi.nz'), `From: ${header(m2, 'From')}`);
ok(header(m2, 'Reply-To').includes('reception@acme.co.nz'), `Reply-To: ${header(m2, 'Reply-To')}`);
await host(`${A}/settings/email`, { method: 'PUT', body: { fromName: '', replyTo: '', from: 'reception@acme.co.nz' } });
await host(`${A}/email/test`, { method: 'POST', body: { to: 'jane@acme.co.nz' } });
const m3 = await waitMail(3);
ok(header(m3, 'From').includes('reception@acme.co.nz'), 'a business can use its own Send from address');
ok(/Acme/.test(header(m3, 'From')), 'empty sender name falls back to the company name');
await host(`${A}/settings/email`, { method: 'PUT', body: { from: 'not-an-email' }, expect: 400 });
ok(true, 'bad address refused');

console.log('Only Host Admins');
await client()('/api/host/email', { expect: 401 });
ok(true, 'signed-out user refused');

// Put things back for other tests.
await host(`${A}/settings/email`, { method: 'PUT', body: { fromName: 'Acme Reception', replyTo: '', from: 'reception@acme.co.nz' } });
await host('/api/host/email', { method: 'PUT', body: { method: 'none' } });
ok((await host(`${A}/email/status`)).mode === 'own', 'turning platform email off goes back to the business’s own server');
sink.close();
console.log('platform email OK');
