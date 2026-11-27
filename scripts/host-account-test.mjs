// Host Admin "My account" and "Also admin of". Run after smoke-test.mjs and multibusiness-test.mjs:
//   node scripts/host-account-test.mjs http://localhost:8080
const base = process.argv[2] || 'http://localhost:8080';
const ok = (cond, msg) => { if (!cond) throw new Error(`FAILED: ${msg}`); console.log(`  ✓ ${msg}`); };
function client() {
  let cookie = '';
  return async (path, { method = 'GET', body, expect = 200 } = {}) => {
    const res = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    if (res.status !== expect) throw new Error(`${method} ${path} → ${res.status} (expected ${expect}): ${text.slice(0, 300)}`);
    return text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
  };
}
const PW = 'correct-horse-battery';
const host = client();
await host('/api/auth/login', { method: 'POST', body: { email: 'admin@acme.co.nz', password: PW } });
const other = client();
await other('/api/auth/login', { method: 'POST', body: { email: 'admin@acme.co.nz', password: PW } });

console.log('My account');
const me = await host('/api/host/me');
ok(me.email === 'admin@acme.co.nz' && Array.isArray(me.links), 'my details load');
await host('/api/host/me', { method: 'PUT', body: { name: 'Hana Host', email: me.email } });
ok((await host('/api/host/me')).name === 'Hana Host', 'name changed without a password');
await host('/api/host/me', { method: 'PUT', body: { name: 'Hana Host', email: 'hana@vsi.nz' }, expect: 400 });
ok(true, 'email change without the current password refused');
await host('/api/host/me', { method: 'PUT', body: { name: 'Hana Host', email: 'hana@vsi.nz', current: PW } });
ok((await host('/api/host/me')).email === 'hana@vsi.nz', 'email changed with the current password');

console.log('Password');
await host('/api/host/me/password', { method: 'PUT', body: { current: 'wrong', password: 'x'.repeat(12) }, expect: 400 });
ok(true, 'wrong current password refused');
await host('/api/host/me/password', { method: 'PUT', body: { current: PW, password: 'short' }, expect: 400 });
ok(true, 'short new password refused');
const NEW = 'a-brand-new-passphrase';
await host('/api/host/me/password', { method: 'PUT', body: { current: PW, password: NEW } });
await host('/api/host/me');
ok(true, 'password changed, this session still works');
await other('/api/host/me', { expect: 401 });
ok(true, 'other sessions signed out');
await client()('/api/auth/login', { method: 'POST', body: { email: 'hana@vsi.nz', password: PW }, expect: 401 });
await client()('/api/auth/login', { method: 'POST', body: { email: 'hana@vsi.nz', password: NEW } });
ok(true, 'new email + new password sign in; old password refused');

console.log('Also admin of');
const beta = (await host('/api/host/businesses', { method: 'POST', body: { name: `Linked Co ${Date.now()}` } })).business;
const added = await host('/api/host/admins', { method: 'POST', body: { name: 'Manu Manager', email: 'manu@vsi.nz', password: 'x'.repeat(12) } });
await host(`/api/host/admins/${added.id}/links`, { method: 'PUT', body: { links: [{ business_id: beta.id, contact: true }] } });
const admins = await host('/api/host/admins');
const manu = admins.find((a) => a.id === added.id);
ok(manu.links.length === 1 && manu.links[0].business_id === beta.id && manu.links[0].contact, `linked to ${beta.name} as point of contact`);
const m = client();
await m('/api/auth/login', { method: 'POST', body: { email: 'manu@vsi.nz', password: 'x'.repeat(12) } });
const betaUsers = await m(`/api/b/${beta.slug}/admin/managers`);
ok(betaUsers.some((u) => u.email === 'manu@vsi.nz' && u.contact), 'business admin sees their point of contact');
await host(`/api/host/admins/${added.id}/links`, { method: 'PUT', body: { links: [] } });
ok((await host('/api/host/admins')).find((a) => a.id === added.id).links.length === 0, 'links cleared');
await host(`/api/host/businesses/${beta.id}`, { method: 'DELETE', body: { confirm: beta.slug } });
await host(`/api/host/admins/${added.id}`, { method: 'DELETE' });
// Put the account back so the test can run again.
await host('/api/host/me', { method: 'PUT', body: { name: me.name, email: 'admin@acme.co.nz', current: NEW } });
await host('/api/host/me/password', { method: 'PUT', body: { current: NEW, password: PW } });
console.log('host account OK');
