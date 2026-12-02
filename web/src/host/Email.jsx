import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Toggle } from '../admin/AdminApp.jsx';

/** /host/email — the one mail server every business's alerts go through. */
export default function Email() {
  const [e, setE] = useState(null);
  const [msg, setMsg] = useState(null);
  const [testTo, setTestTo] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api('/api/host/email').then((x) => setE({ ...x, password: '' })).catch((err) => setMsg(['bad', err.message])); }, []);
  if (!e) return msg ? <div className={`a-msg ${msg[0]}`}>{msg[1]}</div> : null;
  const set = (patch) => setE((x) => ({ ...x, ...patch }));
  const method = (m) => set({
    method: m,
    port: m === 'relay' ? 25 : m === 'smtp' ? 587 : e.port,
    security: m === 'relay' ? 'none' : m === 'smtp' ? 'starttls' : e.security,
  });
  const save = async () => {
    try {
      const r = await api('/api/host/email', { method: 'PUT', body: e });
      setE({ ...r, password: '' });
      setMsg(['ok', r.method === 'none' ? 'Saved. Platform email is off.' : 'Saved. Every business now sends through this server.']);
    } catch (err) { setMsg(['bad', err.message]); }
  };
  const test = async () => {
    setBusy(true);
    try {
      await api('/api/host/email/test', { method: 'POST', body: { to: testTo } });
      setMsg(['ok', `Test email sent to ${testTo}. Check the inbox (and junk folder).`]);
    } catch (err) { setMsg(['bad', err.message]); } finally { setBusy(false); }
  };

  return (
    <>
      <div className="a-head"><div><h1>Email</h1><p>One mail server for every business. Every alert comes from your address below, shows the business’s name as the sender, and replies go to its reception mailbox.</p></div></div>
      <section className="a-card">
        <h2>How email is sent</h2>
        <div className="a-tabs">
          {[['relay', 'SMTP relay (no login)'], ['smtp', 'SMTP with login'], ['none', 'Off']].map(([k, label]) => (
            <button key={k} type="button" className={e.method === k ? 'on' : ''} onClick={() => method(k)}>{label}</button>
          ))}
        </div>
        {e.method === 'relay' && <p className="sub" style={{ margin: 0 }}>A mail server that accepts mail from this server’s IP address without a login, e.g. pmg.ourcloud.nz.</p>}
        {e.method === 'smtp' && <p className="sub" style={{ margin: 0 }}>A provider that needs a username and password or API key: SMTP2GO, Brevo, Amazon SES and so on.</p>}
        {e.method === 'none' && <p className="sub" style={{ margin: 0 }}>Off: businesses that set up their own mail server before keep using it; the rest send no email.</p>}
        {e.method !== 'none' && (
          <>
            <div className="a-grid2">
              <label className="a-field">Mail server <span className="hint">Name or IP address</span><input className="a-input" placeholder="pmg.ourcloud.nz" value={e.host} onChange={(x) => set({ host: x.target.value })} /></label>
              <div className="a-form-row" style={{ flexWrap: 'nowrap' }}>
                <label className="a-field" style={{ width: 100, flex: 'none' }}>Port<input className="a-input" inputMode="numeric" value={e.port} onChange={(x) => set({ port: x.target.value.replace(/\D/g, '') })} /></label>
                <label className="a-field" style={{ flex: 1 }}>Security
                  <select className="a-select" value={e.security} onChange={(x) => set({ security: x.target.value })}>
                    <option value="none">None (port 25 relay)</option>
                    <option value="starttls">STARTTLS (usually port 587)</option>
                    <option value="tls">TLS (usually port 465)</option>
                  </select>
                </label>
              </div>
            </div>
            {e.method === 'smtp' && (
              <div className="a-grid2">
                <label className="a-field">Username<input className="a-input" autoComplete="off" value={e.user} onChange={(x) => set({ user: x.target.value })} /></label>
                <label className="a-field">Password / API key <span className="hint">{e.hasPassword ? 'Saved. Leave empty to keep it.' : 'Stored encrypted'}</span>
                  <input className="a-input" type="password" autoComplete="new-password" value={e.password} onChange={(x) => set({ password: x.target.value })} /></label>
              </div>
            )}
            <div className="a-grid2">
              <label className="a-field">Send from <span className="hint">Every business sends from this</span><input className="a-input" type="email" placeholder="reception@vsi.nz" value={e.from} onChange={(x) => set({ from: x.target.value })} /></label>
              <label className="a-field">Default sender name <span className="hint">If no company name</span><input className="a-input" value={e.fromName} onChange={(x) => set({ fromName: x.target.value })} /></label>
            </div>
            <div className="a-toggle-row"><span>Accept the mail server’s self-signed certificate</span><Toggle on={e.allowSelfSigned} label="Allow self-signed certificate" onChange={(v) => set({ allowSelfSigned: v })} /></div>
          </>
        )}
        <div className="a-row"><button type="button" className="a-btn primary" onClick={save}>Save</button></div>
        {msg && <div className={`a-msg ${msg[0]}`} role="status">{msg[1]}</div>}
        {e.method !== 'none' && (
          <div className="a-form-row" style={{ borderTop: '1px solid var(--line)', paddingTop: 16 }}>
            <label className="a-field" style={{ flex: '1 1 240px' }}>Send a test email to<input className="a-input" type="email" value={testTo} onChange={(x) => setTestTo(x.target.value)} /></label>
            <button type="button" className="a-btn" disabled={busy || !testTo} onClick={test}>{busy ? 'Sending…' : 'Send test'}</button>
          </div>
        )}
      </section>
      <section className="a-card">
        <h2>So emails don’t land in junk</h2>
        <p className="sub" style={{ margin: 0 }}>In the DNS for your sending domain (Cloudflare for vsi.nz), add your mail server to the SPF record, turn on DKIM signing at the mail server, and add a DMARC record (start with <code>p=none</code>). Emails then come from your domain with the business’s name, and replies go to the business.</p>
      </section>
    </>
  );
}
