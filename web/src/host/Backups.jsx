import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Toggle } from '../admin/AdminApp.jsx';

const size = (n) => (n > 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n > 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const when = (d) => new Date(d).toLocaleString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const hourLabel = (h) => `${((h + 11) % 12) + 1}:00 ${h < 12 ? 'am' : 'pm'}`;
const TYPE = { local: 'This server', gdrive: 'Google Drive', webdav: 'Nextcloud / WebDAV', s3: 'S3-compatible' };
const DRIVE_NOTE = {
  connected: ['ok', 'Google Drive is connected.'],
  denied: ['bad', 'Google Drive wasn’t connected (access was declined).'],
  failed: ['bad', 'Couldn’t finish connecting Google Drive. Check the client ID and secret, then try again.'],
  'needs-keys': ['warn', 'Paste the Google client ID and secret first.'],
  'no-refresh': ['bad', 'Google didn’t give lasting access. Remove VSI at myaccount.google.com/permissions, then connect again.'],
};

/** After a restore: wait for the server to go down and come back, then go to the sign-in page. */
export async function waitForRestart(to = '/host') {
  let down = false;
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const r = await fetch('/api/health', { cache: 'no-store' });
      if (r.ok && (down || i > 8)) break;
    } catch { down = true; }
  }
  window.location.href = to;
}

/** Upload a backup to restore. Asks for the passphrase if the file is protected. */
export async function restoreFrom(file, { setupToken } = {}) {
  let pass = '';
  if (/\.enc$/i.test(file.name)) {
    pass = window.prompt('This backup is protected. Enter its passphrase:') ?? '';
    if (!pass) throw new Error('Enter the passphrase to restore this backup.');
  }
  const fd = new FormData();
  fd.append('file', file);
  const headers = {};
  if (pass) headers['X-Backup-Passphrase'] = encodeURIComponent(pass);
  if (setupToken) headers['X-Setup-Token'] = setupToken;
  const res = await fetch('/api/host/restore', { method: 'POST', body: fd, credentials: 'same-origin', headers });
  const d = await res.json().catch(() => null);
  if (!res.ok) throw new Error(d?.error || `The restore failed (HTTP ${res.status}). Nothing was changed.`);
  return d;
}

export default function Backups() {
  const [info, setInfo] = useState(null);
  const [businesses, setBusinesses] = useState([]);
  const [bizId, setBizId] = useState('');
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const input = useRef(null);
  const load = () => api('/api/host/backup/info').then(setInfo).catch((e) => setMsg(['bad', e.message]));
  useEffect(() => {
    load();
    api('/api/host/businesses').then((b) => { setBusinesses(b); if (b[0]) setBizId(String(b[0].id)); }).catch(() => {});
  }, []);

  const pick = async (f) => {
    if (!f) return;
    if (!window.confirm('Restore this backup?\n\nEverything on this server (every business, visitor, staff member, tablet, file and setting) will be replaced by what is in the backup. The current data is kept aside until you delete it. Everyone is signed out and the app restarts for a few seconds.')) {
      input.current.value = '';
      return;
    }
    setBusy(true);
    setMsg(['', 'Uploading and checking the backup…']);
    try {
      const r = await restoreFrom(f);
      setMsg(['ok', `Backup from ${when(r.restoredFrom)} checked. Restarting the app…${r.keyMismatch ? ' This server’s SECRET_KEY is different from the one the backup was made with, so saved email passwords and backup destinations will need entering again.' : ''}`]);
      await waitForRestart('/host');
    } catch (e) {
      setMsg(['bad', e.message]);
      setBusy(false);
      input.current.value = '';
    }
  };
  const dropPrevious = async () => {
    if (!window.confirm('Delete the data that was replaced by the last restore? This can’t be undone.')) return;
    await api('/api/host/backup/previous', { method: 'DELETE' });
    load();
  };

  return (
    <>
      <div className="a-head"><div><h1>Backups</h1><p className="sub">Keep a safe copy of everything, move VSI to another server, or back up one business on its own.</p></div></div>
      <section className="a-card">
        <h2>Whole site</h2>
        <p className="sub" style={{ margin: 0 }}>One file with every business, visitor, staff member, tablet, uploaded file and setting. Keep it private.
          To move servers: set up the new one, choose <strong>Restore a backup</strong> on its first-time setup screen, and pick this file.</p>
        <div className="a-row">
          <a className="a-btn primary" href="/api/host/backup/download" download>Download backup</a>
          <button type="button" className="a-btn" disabled={busy} onClick={() => input.current?.click()}>Restore a backup…</button>
          <input ref={input} type="file" accept=".tgz,.enc,application/gzip" hidden onChange={(e) => pick(e.target.files?.[0])} aria-label="Backup file to restore" />
        </div>
        {msg && <div className={`a-msg ${msg[0]}`} role="status">{msg[1]}</div>}
        {info?.previous && (
          <div className="a-msg warn">
            The data from before the last restore ({when(info.previous.at)}) is still kept on the server.{' '}
            <button type="button" className="a-link" onClick={dropPrevious}>Delete it</button>
          </div>
        )}
      </section>

      <section className="a-card">
        <h2>One business</h2>
        <p className="sub" style={{ margin: 0 }}>A file with one business’s settings, staff, visits, tablets and images, for their records or before big changes. Password hashes are left out.</p>
        <div className="a-form-row">
          <label className="a-field">Business
            <select className="a-input" value={bizId} onChange={(e) => setBizId(e.target.value)}>
              {businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </label>
          <a className={`a-btn ${bizId ? '' : 'disabled'}`} href={bizId ? `/api/host/backup/business/${bizId}` : undefined} download>Download business backup</a>
        </div>
      </section>

      <Automatic info={info} reloadInfo={load} />
    </>
  );
}

function Automatic({ info, reloadInfo }) {
  const [c, setC] = useState(null);
  const [msg, setMsg] = useState(() => DRIVE_NOTE[new URLSearchParams(window.location.search).get('drive')] || null);
  const [adding, setAdding] = useState(null);
  const [busyId, setBusyId] = useState('');
  const load = () => api('/api/host/backup/config').then(setC).catch((e) => setMsg(['bad', e.message]));
  useEffect(() => {
    load();
    if (msg) window.history.replaceState(null, '', window.location.pathname);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!c) return null;
  const guard = async (fn, okMsg, id = 'x') => {
    setMsg(null);
    setBusyId(id);
    try {
      const r = await fn();
      if (okMsg) setMsg(['ok', typeof okMsg === 'function' ? okMsg(r) : okMsg]);
      await load();
      reloadInfo();
    } catch (e) { setMsg(['bad', e.message]); } finally { setBusyId(''); }
  };
  const saveSchedule = (patch) => {
    const s = { ...c.schedule, ...patch };
    setC({ ...c, schedule: s });
    return api('/api/host/backup/schedule', { method: 'PUT', body: s }).catch((e) => setMsg(['bad', e.message]));
  };

  return (
    <section className="a-card">
      <h2>Automatic backups</h2>
      <p className="sub" style={{ margin: 0 }}>A whole-site backup every night, sent to each destination that’s switched on. Only the newest copies are kept; other files in those folders are never touched.</p>
      <div className="a-toggle-row"><span>Back up automatically every day</span><Toggle on={c.schedule.enabled} label="Back up automatically" onChange={(v) => saveSchedule({ enabled: v })} /></div>
      <div className="a-grid-fields" style={{ '--cols': 3 }}>
        <label className="a-field">At
          <select className="a-input" value={c.schedule.hour} onChange={(e) => saveSchedule({ hour: Number(e.target.value) })}>
            {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
          </select>
        </label>
        <label className="a-field">Copies to keep
          <input className="a-input" type="number" min={1} max={365} value={c.schedule.keep}
            onChange={(e) => setC({ ...c, schedule: { ...c.schedule, keep: e.target.value } })}
            onBlur={() => saveSchedule({ keep: Math.min(365, Math.max(1, Number(c.schedule.keep) || 14)) })} />
        </label>
        <div className="a-field"><span>Time zone</span><div className="a-static">{c.timeZone}</div></div>
      </div>
      <p className="hint" style={{ margin: 0 }}>If the server is off at that time, the backup runs when it next starts.</p>

      <h3 className="a-h3">Destinations</h3>
      {c.destinations.length === 0 && <p className="sub">Nowhere yet. Add one below.</p>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {c.destinations.map((d) => (
          <div key={d.id} className="a-dest">
            <div style={{ flex: '1 1 260px', minWidth: 0 }}>
              <div className="a-row" style={{ gap: 8 }}><strong>{d.name}</strong>{d.name !== TYPE[d.type] && <span className="badge">{TYPE[d.type]}</span>}</div>
              <div className="muted" style={{ overflowWrap: 'anywhere' }}>{d.summary}</div>
              {d.lastAt && <div className={d.lastOk ? 'ok-ink' : 'bad-ink'}>{d.lastOk ? 'Last backup' : 'Last attempt failed'} · {when(d.lastAt)}{d.lastMsg ? ` · ${d.lastMsg}` : ''}</div>}
            </div>
            <div className="a-row" style={{ flexWrap: 'wrap' }}>
              <Toggle on={d.enabled} label={`${d.name} on`} onChange={(v) => guard(() => api(`/api/host/backup/destinations/${d.id}`, { method: 'PATCH', body: { enabled: v } }))} />
              <button type="button" className="a-btn sm" disabled={!!busyId} onClick={() => guard(() => api(`/api/host/backup/destinations/${d.id}/test`, { method: 'POST', body: {} }), (r) => r.message, d.id)}>{busyId === d.id ? 'Working…' : 'Test'}</button>
              <button type="button" className="a-btn sm" disabled={!!busyId} onClick={() => guard(() => api('/api/host/backup/run', { method: 'POST', body: { id: d.id } }), (r) => (r.results[0]?.ok ? r.results[0].message : `Failed: ${r.results[0]?.message}`), d.id)}>Back up now</button>
              {d.type !== 'local' && <button type="button" className="a-btn sm danger" disabled={!!busyId} onClick={() => window.confirm(`Remove “${d.name}”? Copies already sent stay where they are.`) && guard(() => api(`/api/host/backup/destinations/${d.id}`, { method: 'DELETE' }))}>Remove</button>}
            </div>
          </div>
        ))}
      </div>
      {msg && <div className={`a-msg ${msg[0]}`} role="status">{msg[1]}</div>}

      {!adding && (
        <div className="a-row">
          <GoogleDrive c={c} reload={load} setMsg={setMsg} />
          <button type="button" className="a-btn" onClick={() => setAdding('webdav')}>+ Nextcloud / WebDAV</button>
          <button type="button" className="a-btn" onClick={() => setAdding('s3')}>+ S3-compatible</button>
          <button type="button" className="a-btn primary" disabled={!!busyId} onClick={() => guard(() => api('/api/host/backup/run', { method: 'POST', body: {} }), (r) => r.results.map((x) => `${x.name}: ${x.ok ? 'done' : x.message}`).join(' · '), 'all')}>{busyId === 'all' ? 'Backing up…' : 'Back up everywhere now'}</button>
        </div>
      )}
      {adding && <AddDestination type={adding} onDone={() => { setAdding(null); load(); }} onCancel={() => setAdding(null)} />}

      {info?.local?.length > 0 && (
        <>
          <h3 className="a-h3">Copies on this server</h3>
          <div className="a-table-wrap"><table className="a-table">
            <thead><tr><th>File</th><th>Made</th><th>Size</th><th /></tr></thead>
            <tbody>{info.local.map((f) => (
              <tr key={f.name}><td style={{ wordBreak: 'break-all' }}>{f.name}</td><td>{when(f.at)}</td><td>{size(f.size)}</td>
                <td style={{ textAlign: 'right' }}><a className="a-btn sm" href={`/api/host/backup/local/${encodeURIComponent(f.name)}`} download>Download</a></td></tr>
            ))}</tbody>
          </table></div>
          <p className="hint" style={{ margin: 0 }}>These are in the app’s data volume, on the same server. Also send copies somewhere else in case the server itself is lost.</p>
        </>
      )}

      <Passphrase encrypted={c.encrypted} reload={load} setMsg={setMsg} />
    </section>
  );
}

function Passphrase({ encrypted, reload, setMsg }) {
  const [open, setOpen] = useState(false);
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const save = async (value) => {
    try {
      await api('/api/host/backup/passphrase', { method: 'PUT', body: { passphrase: value } });
      setOpen(false); setP1(''); setP2('');
      setMsg(['ok', value ? 'Backups are now protected with your passphrase.' : 'Passphrase protection is off.']);
      reload();
    } catch (e) { setMsg(['bad', e.message]); }
  };
  return (
    <>
      <h3 className="a-h3">Passphrase protection</h3>
      <div className="a-toggle-row">
        <div><strong>{encrypted ? 'On: backups are encrypted' : 'Off'}</strong>
          <div className="sub" style={{ margin: '2px 0 0' }}>Encrypts every backup file (.tgz.enc), downloads included. You’ll need the passphrase to restore. <strong>A lost passphrase can’t be recovered</strong>, and nor can the backups made with it.</div></div>
        {encrypted ? <button type="button" className="a-btn sm" onClick={() => window.confirm('Turn passphrase protection off? New backups won’t be encrypted.') && save(null)}>Turn off</button>
          : <button type="button" className="a-btn sm" onClick={() => setOpen(true)}>Set a passphrase</button>}
      </div>
      {open && (
        <form className="a-grid-fields" style={{ '--cols': 3 }} onSubmit={(e) => { e.preventDefault(); if (p1 !== p2) { setMsg(['bad', 'The two passphrases don’t match.']); return; } save(p1); }}>
          <label className="a-field">Passphrase<input className="a-input" type="password" autoComplete="new-password" value={p1} onChange={(e) => setP1(e.target.value)} minLength={8} required /></label>
          <label className="a-field">Type it again<input className="a-input" type="password" autoComplete="new-password" value={p2} onChange={(e) => setP2(e.target.value)} minLength={8} required /></label>
          <div className="a-field"><span aria-hidden="true">&nbsp;</span><div className="a-row" style={{ flexWrap: 'nowrap' }}><button type="submit" className="a-btn primary">Save</button><button type="button" className="a-btn" onClick={() => setOpen(false)}>Cancel</button></div></div>
        </form>
      )}
    </>
  );
}

function GoogleDrive({ c, reload, setMsg }) {
  const [open, setOpen] = useState(false);
  const [id, setId] = useState(c.google?.clientId || '');
  const [secret, setSecret] = useState('');
  if (c.destinations.some((d) => d.type === 'gdrive')) return null;
  if (!open) return <button type="button" className="a-btn" onClick={() => setOpen(true)}>+ Google Drive</button>;
  const saveKeys = async () => {
    try { await api('/api/host/backup/google', { method: 'PUT', body: { clientId: id, clientSecret: secret || undefined } }); window.location.href = '/api/host/backup/drive/start'; } catch (e) { setMsg(['bad', e.message]); }
  };
  return (
    <div className="a-panel" style={{ flexBasis: '100%' }}>
      <strong>Connect Google Drive</strong>
      <ol className="sub" style={{ margin: 0, paddingLeft: 20, lineHeight: 1.6 }}>
        <li>In Google Cloud Console, create an OAuth client of type <strong>Web application</strong> and turn on the Google Drive API.</li>
        <li>Add this as an <strong>Authorised redirect URI</strong>: <code>{c.redirectUri}</code></li>
        <li>Publish the OAuth consent screen (<strong>In production</strong>). While it says “Testing”, Google ends the connection after 7 days.</li>
        <li>VSI only asks for access to the files it creates (drive.file), in a folder called “VSI backups”.</li>
      </ol>
      {!c.httpsOk && <div className="a-msg warn">Google needs this site on https with a real domain. Set APP_URL to the https address first.</div>}
      <div className="a-grid-fields" style={{ '--cols': 2 }}>
        <label className="a-field">Client ID<input className="a-input" value={id} onChange={(e) => setId(e.target.value)} /></label>
        <label className="a-field">Client secret<input className="a-input" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={c.google?.hasSecret ? 'Saved (leave empty to keep)' : ''} /></label>
      </div>
      <div className="a-row"><button type="button" className="a-btn primary" onClick={saveKeys}>Save and connect</button><button type="button" className="a-btn" onClick={() => setOpen(false)}>Cancel</button></div>
    </div>
  );
}

function AddDestination({ type, onDone, onCancel }) {
  const [f, setF] = useState(type === 'webdav' ? { name: 'Nextcloud', url: '', username: '', password: '' }
    : { name: 'S3 backups', endpoint: '', region: '', bucket: '', prefix: 'vsi', accessKey: '', secretKey: '', pathStyle: true });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const save = async (e) => {
    e.preventDefault();
    setBusy(true); setErr('');
    try {
      const d = await api('/api/host/backup/destinations', { method: 'POST', body: { type, ...f } });
      try { await api(`/api/host/backup/destinations/${d.id}/test`, { method: 'POST', body: {} }); } catch (t) { setErr(`Saved, but the test failed: ${t.message}`); setBusy(false); return; }
      onDone();
    } catch (x) { setErr(x.message); setBusy(false); }
  };
  return (
    <form className="a-panel" onSubmit={save}>
      <strong>{type === 'webdav' ? 'Add Nextcloud / WebDAV' : 'Add S3-compatible storage'}</strong>
      {type === 'webdav' ? (
        <>
          <p className="sub" style={{ margin: 0 }}>For Nextcloud the address looks like <code>https://cloud.example.com/remote.php/dav/files/USERNAME/VSI%20backups</code>. Use an app password (Settings › Security › Devices &amp; sessions), not your main password.</p>
          <div className="a-grid-fields" style={{ '--cols': 2 }}>
            <label className="a-field">Name<input className="a-input" value={f.name} onChange={set('name')} required /></label>
            <label className="a-field">Folder address<input className="a-input" value={f.url} onChange={set('url')} placeholder="https://…" required /></label>
            <label className="a-field">Username<input className="a-input" value={f.username} onChange={set('username')} autoComplete="off" required /></label>
            <label className="a-field">App password<input className="a-input" type="password" value={f.password} onChange={set('password')} autoComplete="new-password" required /></label>
          </div>
        </>
      ) : (
        <>
          <p className="sub" style={{ margin: 0 }}>Works with AWS S3, Backblaze B2, Wasabi, MinIO and Cloudflare R2. Use a key that can only reach this bucket.</p>
          <div className="a-grid-fields" style={{ '--cols': 3 }}>
            <label className="a-field">Name<input className="a-input" value={f.name} onChange={set('name')} required /></label>
            <label className="a-field">Endpoint<input className="a-input" value={f.endpoint} onChange={set('endpoint')} placeholder="s3.ap-southeast-2.amazonaws.com" required /></label>
            <label className="a-field">Region<input className="a-input" value={f.region} onChange={set('region')} placeholder="ap-southeast-2" required /></label>
            <label className="a-field">Bucket<input className="a-input" value={f.bucket} onChange={set('bucket')} required /></label>
            <label className="a-field">Folder (prefix)<input className="a-input" value={f.prefix} onChange={set('prefix')} /></label>
            <div className="a-field"><span>Address style</span><label className="a-check"><input type="checkbox" checked={f.pathStyle} onChange={set('pathStyle')} /> Path-style (MinIO, most others)</label></div>
            <label className="a-field">Access key<input className="a-input" value={f.accessKey} onChange={set('accessKey')} autoComplete="off" required /></label>
            <label className="a-field">Secret key<input className="a-input" type="password" value={f.secretKey} onChange={set('secretKey')} autoComplete="new-password" required /></label>
          </div>
        </>
      )}
      {err && <div className="a-msg bad" role="alert">{err}</div>}
      <div className="a-row"><button type="submit" className="a-btn primary" disabled={busy}>{busy ? 'Saving and testing…' : 'Save and test'}</button><button type="button" className="a-btn" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}
