import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Toggle } from '../admin/AdminApp.jsx';

/** /host/account — the signed-in Host Admin's own details, password and "Also admin of". */
export default function Account({ onChanged }) {
  const [me, setMe] = useState(null);
  const [f, setF] = useState(null);
  const [pw, setPw] = useState({ current: '', password: '', again: '' });
  const [msg, setMsg] = useState({});
  const load = () => api('/api/host/me').then((m) => { setMe(m); setF({ name: m.name, email: m.email, current: '' }); });
  useEffect(() => { load().catch((e) => setMsg({ profile: ['bad', e.message] })); }, []);
  if (!me || !f) return null;
  const emailChanged = f.email.trim().toLowerCase() !== me.email;

  const saveProfile = async (e) => {
    e.preventDefault();
    try {
      await api('/api/host/me', { method: 'PUT', body: f });
      setMsg({ profile: ['ok', emailChanged ? 'Saved. Use the new email next time you sign in.' : 'Saved.'] });
      await load();
      onChanged?.();
    } catch (err) { setMsg({ profile: ['bad', err.message] }); }
  };
  const savePassword = async (e) => {
    e.preventDefault();
    if (pw.password !== pw.again) { setMsg({ password: ['bad', 'The two new passwords don’t match.'] }); return; }
    try {
      await api('/api/host/me/password', { method: 'PUT', body: { current: pw.current, password: pw.password } });
      setPw({ current: '', password: '', again: '' });
      setMsg({ password: ['ok', 'Password changed. You’ve been signed out on every other device.'] });
    } catch (err) { setMsg({ password: ['bad', err.message] }); }
  };

  return (
    <>
      <div className="a-head"><div><h1>My account</h1><p>Your sign-in details for the Host console, and the businesses you look after.</p></div></div>

      <section className="a-card">
        <h2>Your details</h2>
        <form onSubmit={saveProfile} className="a-grid-fields" style={{ '--cols': 3 }}>
          <label className="a-field">Name<input className="a-input" autoComplete="name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></label>
          <label className="a-field">Email <span className="hint">You sign in with this</span><input className="a-input" type="email" autoComplete="username" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} required /></label>
          {emailChanged
            ? <label className="a-field">Current password <span className="hint">Needed to change email</span><input className="a-input" type="password" autoComplete="current-password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} required /></label>
            : <div className="a-field"><span aria-hidden="true">&nbsp;</span><div><button type="submit" className="a-btn primary">Save details</button></div></div>}
          {emailChanged && <div style={{ gridColumn: '1 / -1' }}><button type="submit" className="a-btn primary">Save details</button></div>}
        </form>
        {msg.profile && <div className={`a-msg ${msg.profile[0]}`} role="status">{msg.profile[1]}</div>}
      </section>

      <section className="a-card">
        <h2>Change password</h2>
        <form onSubmit={savePassword} className="a-grid-fields" style={{ '--cols': 3 }}>
          <label className="a-field">Current password<input className="a-input" type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} required /></label>
          <label className="a-field">New password <span className="hint">At least 10 characters</span><input className="a-input" type="password" autoComplete="new-password" minLength={10} value={pw.password} onChange={(e) => setPw({ ...pw, password: e.target.value })} required /></label>
          <label className="a-field">New password again<input className="a-input" type="password" autoComplete="new-password" minLength={10} value={pw.again} onChange={(e) => setPw({ ...pw, again: e.target.value })} required /></label>
          <div style={{ gridColumn: '1 / -1' }}><button type="submit" className="a-btn primary">Change password</button></div>
        </form>
        {msg.password && <div className={`a-msg ${msg.password[0]}`} role="status">{msg.password[1]}</div>}
      </section>

      <section className="a-card">
        <h2>Also admin of</h2>
        <p className="sub" style={{ margin: 0 }}>Businesses you look after as their business manager. You can open their admin, and if you’re their <strong>point of contact</strong> their own admins see your name and email under Settings › Admin users as who to ask for help.</p>
        <LinksEditor adminId={me.id} links={me.links} onSaved={(m) => { setMsg({ links: ['ok', m] }); load(); }} onError={(m) => setMsg({ links: ['bad', m] })} />
        {msg.links && <div className={`a-msg ${msg.links[0]}`} role="status">{msg.links[1]}</div>}
      </section>
    </>
  );
}

/** Tick businesses and mark which ones you are the point of contact for. Used here and on the Host Admins page. */
export function LinksEditor({ adminId, links, onSaved, onError }) {
  const [businesses, setBusinesses] = useState(null);
  const [sel, setSel] = useState(() => new Map((links || []).map((l) => [l.business_id, l.contact])));
  const [filter, setFilter] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => { api('/api/host/businesses').then(setBusinesses).catch((e) => onError?.(e.message)); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setSel(new Map((links || []).map((l) => [l.business_id, l.contact]))); }, [links]);
  if (!businesses) return null;
  if (!businesses.length) return <p className="sub">There are no businesses yet.</p>;
  const toggle = (id, on) => { const m = new Map(sel); if (on) m.set(id, m.get(id) ?? true); else m.delete(id); setSel(m); };
  const contact = (id, on) => { const m = new Map(sel); m.set(id, on); setSel(m); };
  const shown = businesses.filter((b) => !filter || b.name.toLowerCase().includes(filter.toLowerCase()));
  const save = async () => {
    setSaving(true);
    try {
      await api(`/api/host/admins/${adminId}/links`, { method: 'PUT', body: { links: [...sel].map(([business_id, c]) => ({ business_id, contact: c })) } });
      onSaved?.(sel.size ? `Saved. ${sel.size} business${sel.size === 1 ? '' : 'es'}.` : 'Saved. Not linked to any business.');
    } catch (e) { onError?.(e.message); } finally { setSaving(false); }
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {businesses.length > 8 && <input className="a-input" style={{ maxWidth: 340 }} placeholder="Find a business" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Find a business" />}
      <div className="a-links">
        {shown.map((b) => {
          const on = sel.has(b.id);
          return (
            <div key={b.id} className={`a-link-row${on ? ' on' : ''}`}>
              <label className="a-check" style={{ height: 'auto', flex: 1, minWidth: 0 }}>
                <input type="checkbox" checked={on} onChange={(e) => toggle(b.id, e.target.checked)} />
                <span style={{ minWidth: 0 }}><strong>{b.name}</strong> <span className="muted">/b/{b.slug}</span></span>
              </label>
              {on && <span className="a-row" style={{ gap: 8, fontSize: 13.5 }}>Point of contact<Toggle on={sel.get(b.id)} label={`Point of contact for ${b.name}`} onChange={(v) => contact(b.id, v)} /></span>}
            </div>
          );
        })}
      </div>
      <div><button type="button" className="a-btn primary" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save businesses'}</button></div>
    </div>
  );
}
