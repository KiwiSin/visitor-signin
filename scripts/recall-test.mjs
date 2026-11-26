// Remember past visitors. Run after scripts/smoke-test.mjs on the same server:
//   node scripts/recall-test.mjs http://localhost:8080
const B = process.argv[2] || 'http://localhost:8080';
let cookie = '';
const j = async (p, { method = 'GET', body, h, expect = 200 } = {}) => {
  const r = await fetch(B + p, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(h ? {} : cookie ? { Cookie: cookie } : {}), ...(h || {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const sc = r.headers.get('set-cookie');
  if (sc && !h) cookie = sc.split(';')[0];
  const t = await r.text();
  if (r.status !== expect) throw new Error(`${method} ${p} → ${r.status} (expected ${expect}): ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : null;
};
const ok = (c, m) => { if (!c) throw new Error('FAIL ' + m); console.log('  ✓', m); };

await j('/api/auth/login', { method: 'POST', body: { email: 'admin@acme.co.nz', password: 'correct-horse-battery' } });
const settings = await j('/api/admin/settings');
ok(settings.privacy.rememberVisitors === true && settings.privacy.recallCheck === 'mobile', 'on by default, with the mobile check');

const k = await j('/api/admin/kiosks', { method: 'POST', body: { name: 'Recall test' } });
const { token } = await j('/api/kiosk/pair', { method: 'POST', body: { code: k.pairing_code }, h: {} });
const K = { 'X-Kiosk-Token': token };
const boot = await j('/api/kiosk/bootstrap', { h: K });
ok(boot.rememberVisitors === true && boot.recallCheck === 'mobile', 'tablet is told the feature is on');
const contractor = boot.types.find((t) => /contractor/i.test(t.name)) || boot.types[0];
await j('/api/kiosk/visits', { method: 'POST', h: K, body: {
  type: contractor.key, name: 'Morgan Fairweather', company: 'Tidewater Electrical', mobile: '021 555 0147', email: 'morgan@tidewater.example',
  hostId: boot.staff[0].id, answers: boot.questions.map((q) => ({ questionId: q.id, answer: 'no' })), agreed: true,
  signature: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=' } });

ok((await j('/api/kiosk/visitors/suggest?q=mo', { h: K })).length === 0, 'nothing suggested under 3 letters');
let s = await j('/api/kiosk/visitors/suggest?q=morg', { h: K });
ok(s.length === 1 && s[0].name === 'Morgan Fairweather' && s[0].company === 'Tidewater Electrical', 'typing "morg" suggests the past visitor');
ok(!('mobile' in s[0]) && !('email' in s[0]), 'suggestions never include mobile or email');
ok((await j('/api/kiosk/visitors/suggest?q=fairw', { h: K })).length === 1, 'surname matches too');
ok((await j('/api/kiosk/visitors/suggest?q=100%25', { h: K })).length === 0, 'wildcards are taken literally');

const id = s[0].id;
const bad = await j(`/api/kiosk/visitors/${id}/recall`, { method: 'POST', h: K, body: { last3: '999' }, expect: 400 });
ok(bad.code === 'no-match', 'wrong last 3 digits: nothing filled');
await j(`/api/kiosk/visitors/${id}/recall`, { method: 'POST', h: K, body: {}, expect: 400 });
const r = await j(`/api/kiosk/visitors/${id}/recall`, { method: 'POST', h: K, body: { last3: '147' } });
ok(r.mobile === '021 555 0147' && r.email === 'morgan@tidewater.example' && r.company === 'Tidewater Electrical' && r.type === contractor.key, 'right digits: name, company, mobile, email and visit type filled');
for (let i = 0; i < 5; i++) await j(`/api/kiosk/visitors/${id}/recall`, { method: 'POST', h: K, body: { last3: '000' }, expect: 400 });
const locked = await j(`/api/kiosk/visitors/${id}/recall`, { method: 'POST', h: K, body: { last3: '147' }, expect: 429 });
ok(locked.code === 'locked', 'after 5 tries it locks for 15 minutes');

// Another business's tablet can't see these visitors.
const other = await j('/api/kiosk/visitors/suggest?q=morg', { h: { 'X-Kiosk-Token': 'nope' }, expect: 401 });
ok(other, 'needs a paired tablet');

await j('/api/admin/settings/privacy', { method: 'PUT', body: { ...settings.privacy, recallCheck: 'none' } });
ok((await j(`/api/kiosk/visitors/${id}/recall`, { method: 'POST', h: K, body: {} })).mobile === '021 555 0147', 'check off: fills straight away');

await j('/api/admin/settings/privacy', { method: 'PUT', body: { ...settings.privacy, rememberVisitors: false } });
ok((await j('/api/kiosk/visitors/suggest?q=morgan', { h: K })).length === 0, 'turned off: no suggestions');
ok((await j('/api/kiosk/bootstrap', { h: K })).rememberVisitors === false, 'turned off: tablet hides it');
await j(`/api/kiosk/visitors/${id}/recall`, { method: 'POST', h: K, body: { last3: '147' }, expect: 403 });
ok(true, 'turned off: recall refused');
await j('/api/admin/settings/privacy', { method: 'PUT', body: settings.privacy });
console.log('remember past visitors OK');
