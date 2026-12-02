// Plans: Visitor (reception sign-in only) vs Site (plus staff in/out, phone app, staff in roll call).
// Run after scripts/smoke-test.mjs on the same server:  node scripts/plan-test.mjs http://localhost:8080
const base = process.argv[2] || 'http://localhost:8080';
const ok = (cond, msg) => { if (!cond) throw new Error(`FAILED: ${msg}`); console.log(`  ✓ ${msg}`); };

function client() {
  let cookie = '';
  return async (path, { method = 'GET', body, headers = {}, expect = 200 } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    const data = res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
    if (res.status !== expect) throw new Error(`${method} ${path} → ${res.status} (expected ${expect}): ${text.slice(0, 300)}`);
    return data;
  };
}

const host = client();
const anon = client();
await host('/api/auth/login', { method: 'POST', body: { email: 'admin@acme.co.nz', password: 'correct-horse-battery' } });
const slug = `plan-co-${Date.now().toString(36)}`;
const A = `/api/b/${slug}/admin`;

console.log('A new business starts on the Visitor plan');
const { business } = await host('/api/host/businesses', { method: 'POST', body: { name: 'Plan Co', slug } });
ok(business.plan === 'visitor', 'created without the Site switch → Visitor');
ok((await host('/api/host/businesses')).find((b) => b.id === business.id).plan === 'visitor', 'Host list shows the plan');
const status = await host(`/api/b/${slug}/auth/status`);
ok(status.business?.plan === 'visitor', 'admin status tells the app the plan');

const sam = await host(`${A}/staff`, { method: 'POST', body: { name: 'Sam Staff', email: 'sam@plan.co.nz' } });
const k = await host(`${A}/kiosks`, { method: 'POST', body: { name: 'Front desk' } });
const pair = await anon('/api/kiosk/pair', { method: 'POST', body: { code: k.pairing_code } });
const kh = { 'X-Kiosk-Token': pair.token };
const boot = await anon('/api/kiosk/bootstrap', { headers: kh });
ok(boot.plan === 'visitor' && boot.staff.length === 1, 'iPad is told Visitor plan, and still lists staff as hosts');

console.log('Visitor plan: staff in/out and phone app are off');
const plan403 = async (p, opts, msg) => ok((await host(p, { ...opts, expect: 403 })).code === 'plan', msg);
await anon('/api/kiosk/staff', { headers: kh, expect: 403 }).then((r) => ok(r.code === 'plan', 'iPad staff list refused'));
await anon(`/api/kiosk/staff/${sam.id}/presence`, { method: 'POST', headers: kh, body: { state: 'in' }, expect: 403 }).then((r) => ok(r.code === 'plan', 'iPad staff sign-in refused'));
await plan403(`${A}/staff/${sam.id}`, { method: 'PATCH', body: { presence: 'in' } }, 'admin can’t sign staff in');
await plan403(`${A}/staff/${sam.id}/phone-link`, { method: 'POST', body: { send: false } }, 'no phone links');
await plan403(`${A}/staff/phone-links`, { method: 'POST', body: {} }, 'no bulk phone links');
const dash = await host(`${A}/dashboard`);
ok(dash.plan === 'visitor' && dash.staffIn === 0, 'dashboard knows the plan');
const rc = await anon('/api/rollcall/state', { headers: kh });
ok(Array.isArray(rc.people), 'iPad can still open the roll call (visitors)');

console.log('Switch to Site: everything on');
await host(`/api/host/businesses/${business.id}`, { method: 'PUT', body: { plan: 'site' } });
await anon(`/api/kiosk/staff/${sam.id}/presence`, { method: 'POST', headers: kh, body: { state: 'in' } });
ok((await anon('/api/rollcall/state', { headers: kh })).people.some((p) => p.kind === 'staff'), 'staff signed in on the iPad appear in the roll call');
const link = await host(`${A}/staff/${sam.id}/phone-link`, { method: 'POST', body: { send: false } });
const claim = await anon('/api/me/claim', { method: 'POST', body: { invite: link.url.split('?invite=')[1] } });
const ph = { 'X-Staff-Token': claim.token };
ok((await anon('/api/me', { headers: ph })).presence === 'in', 'phone app works');

console.log('Back to Visitor');
await host(`/api/host/businesses/${business.id}`, { method: 'PUT', body: { plan: 'visitor' } });
const staffNow = (await host(`${A}/staff`)).find((s) => s.id === sam.id);
ok(staffNow.presence === 'out', 'staff signed out when the plan drops to Visitor');
ok(!(await anon('/api/rollcall/state', { headers: kh })).people.some((p) => p.kind === 'staff'), 'roll call is visitors only');
await anon('/api/me', { headers: ph, expect: 403 }).then((r) => ok(r.code === 'plan', 'phone app says it’s off (link kept)'));
await host(`/api/host/businesses/${business.id}`, { method: 'PUT', body: { plan: 'site' } });
ok((await anon('/api/me', { headers: ph })).name === 'Sam Staff', 'back on Site: the same phone works again');

await host(`/api/host/businesses/${business.id}`, { method: 'DELETE', body: { confirm: slug } });
console.log('plans OK');
