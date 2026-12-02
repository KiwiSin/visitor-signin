import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

/** The business's plan: 'site' (visitors + staff in/out, phone app) or 'visitor' (reception sign-in only). */
const PlanContext = createContext('site');
export const useStaffInOut = () => useContext(PlanContext) === 'site';
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { IconCog, IconHome, IconList, IconStaff, IconTablet, IconWarn } from '../icons.jsx';
import Dashboard from './Dashboard.jsx';
import { applyTheme, colorsOf, logoFor } from '../theme.js';
import { appPath, slug } from '../tenant.js';
import RollCalls from './RollCalls.jsx';
import Settings from './Settings.jsx';
import Staff from './Staff.jsx';
import Tablets from './Tablets.jsx';
import Visits from './Visits.jsx';

export default function AdminApp() {
  const [status, setStatus] = useState(null);
  const [branding, setBranding] = useState(null);
  const location = useLocation();

  const load = useCallback(async () => {
    const s = await api('/api/auth/status');
    setStatus(s);
    if (s.platform && !s.user) {
      // Main address, nobody signed in: VSI's own sign-in page.
      applyTheme(VSI_BRAND);
      document.title = 'VSI · Admin sign in';
      return;
    }
    const b = await api('/api/public/branding').catch(() => null);
    setBranding(b);
    applyTheme(b);
    document.title = `${b?.companyName || 'Visitor Sign-In'} · Admin`;
  }, []);
  useEffect(() => { load().catch(() => setStatus({ error: true })); }, [load]);
  useEffect(() => {
    const again = () => load().catch(() => setStatus({ error: true }));
    window.addEventListener('vs-signed-out', again);
    return () => window.removeEventListener('vs-signed-out', again);
  }, [load]);

  if (!status) return null;
  if (status.error) return <Message title="Can’t reach the server">Check that the app is running, then reload.</Message>;
  if (status.needsSetup) return <Setup onDone={load} token={new URLSearchParams(location.search).get('token')} />;
  if (!status.business) return <Message title="Business not found">There is no business at this address. Check the link you were given.</Message>;
  if (!status.user) return <Login onDone={load} branding={branding} platform={status.platform} />;
  if (!status.canManage) {
    const u = status.user;
    return (
      <Message title="This account is for a different business">
        You are signed in as {u.email}.{' '}
        {u.businessSlug ? <a href={`/b/${u.businessSlug}/admin`}>Go to {u.businessName}</a> : null}
        {u.isHost ? <> · <a href="/host">Host console</a></> : null}
        {' · '}<button type="button" className="a-btn sm" onClick={async () => { await api('/api/auth/logout', { method: 'POST', body: {} }); load(); }}>Sign out</button>
      </Message>
    );
  }
  if (status.business.status !== 'active' && !status.user.isHost) {
    return <Message title="This business is paused">Sign-in and admin are paused for {status.business.name}. Contact your provider.</Message>;
  }

  return (
    <PlanContext.Provider value={status.business.plan || 'site'}>
    <Shell user={status.user} business={status.business} branding={branding} onLogout={load}>
      {status.business.status !== 'active' && <div className="a-msg warn">This business is paused: its tablets and admins can’t sign in. Resume it in the Host console.</div>}
      <Routes>
        <Route index element={<Dashboard />} />
        <Route path="visits" element={<Visits />} />
        <Route path="staff" element={<Staff />} />
        <Route path="tablets" element={<Tablets />} />
        <Route path="rollcalls" element={<RollCalls />} />
        <Route path="settings/*" element={<Settings onBrandingChange={load} user={status.user} />} />
        <Route path="*" element={<Navigate to="/admin" replace />} />
      </Routes>
    </Shell>
    </PlanContext.Provider>
  );
}

function Message({ title, children }) {
  return <div className="a-center"><div className="a-auth"><VsiLogo size={44} /><h1>{title}</h1><p>{children}</p></div></div>;
}

function Shell({ user, business, branding, onLogout, children }) {
  const navigate = useNavigate();
  const logout = async () => {
    await api('/api/auth/logout', { method: 'POST', body: {} });
    await onLogout();
    navigate('/admin');
  };
  return (
    <div className="a-shell">
      <nav className="a-nav" aria-label="Admin">
        <div className="brand"><img src={logoFor(branding, colorsOf(branding).navBg)} alt={branding?.companyName || business.name} /></div>
        <NavLink end to="/admin"><IconHome /> Dashboard</NavLink>
        <NavLink to="/admin/visits"><IconList /> Visitor log</NavLink>
        <NavLink to="/admin/staff"><IconStaff /> Staff &amp; teams</NavLink>
        <NavLink to="/admin/tablets"><IconTablet /> Tablets</NavLink>
        <NavLink to="/admin/rollcalls"><IconWarn /> Roll calls</NavLink>
        <NavLink to="/admin/settings"><IconCog /> Settings</NavLink>
        <div className="spacer" />
        <a href={appPath('/rollcall')} target="_blank" rel="noreferrer" style={{ background: '#B91C1C', color: '#fff', fontWeight: 700 }}>Emergency roll call ↗</a>
        <a href={appPath('/kiosk')} target="_blank" rel="noreferrer">Open kiosk screen ↗</a>
        {user.isHost && <a href="/host">Host console ↗</a>}
        <div className="who">{business.name}<br />Signed in as {user.name}</div>
        <button type="button" className="link" onClick={logout}>Sign out</button>
        <BuildLine />
      </nav>
      <main className="a-main">{children}</main>
    </div>
  );
}

/** VSI's own look, for the sign-in page on the main address and the Host console. */
export const VSI_BRAND = {
  accent: '#0F766E',
  colors: { accentText: '#FFFFFF', barBg: '#0E1B2C', barText: '#FFFFFF', cardBg: '#FFFFFF', cardText: '#0E1B2C', homeText: '#FFFFFF', bannerBg: '#FEF3C7', bannerText: '#78350F', navBg: '#0E1B2C', navText: '#E5E7EB' },
};

/** "Build abc1234 · 27 Nov 2026" — which version is running, set when the image is built. */
export function BuildLine() {
  // eslint-disable-next-line no-undef
  const b = typeof __BUILD__ !== 'undefined' ? __BUILD__ : null;
  if (!b) return null;
  const date = new Date(b.date).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' });
  return <div className="a-build" title={b.version}>Build {b.version === 'dev' ? 'dev' : b.version.slice(0, 7)} · {date}</div>;
}

export function VsiLogo({ size = 40, dark = false }) {
  return (
    <span className="vsi-logo" style={{ color: dark ? '#FFFFFF' : '#0E1B2C', fontSize: size * 0.82 }}>
      <img src="/site/vsi-mark.svg" width={size} height={size} alt="" />VSI
    </span>
  );
}

export function Login({ onDone, branding, platform = false }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    setError('');
    try {
      const r = await api('/api/auth/login', { method: 'POST', body: { email, password } });
      const st = await api('/api/auth/status');
      if (!st.canManage) {
        // Signed in at another business's address: go to your own.
        if (r.businessSlug && r.businessSlug !== slug) { window.location.href = `/b/${r.businessSlug}/admin`; return; }
        if (r.isHost) { window.location.href = '/host'; return; }
      }
      await onDone();
    } catch (err) {
      setError(err.message);
    }
  };
  if (platform) {
    return (
      <div className="a-center vsi-login">
        <a className="vsi-home" href="/"><VsiLogo size={38} dark /></a>
        <form className="a-auth" onSubmit={submit}>
          <h1 className="vsi-h">Admin sign in</h1>
          <p className="sub" style={{ margin: '-8px 0 4px', color: 'var(--muted)', fontSize: 15 }}>Sign in to manage your business’s visitors, staff and tablets.</p>
          <label className="a-field">Email<input className="a-input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
          <label className="a-field">Password<input className="a-input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
          {error && <div className="a-msg bad" role="alert">{error}</div>}
          <button className="a-btn primary" type="submit" style={{ justifyContent: 'center', height: 48, fontSize: 16 }}>Sign in</button>
        </form>
        <a className="vsi-back" href="/">← Back to vsi.nz</a>
      </div>
    );
  }
  return (
    <div className="a-center">
      <form className="a-auth" onSubmit={submit}>
        <img src={logoFor(branding, '#FFFFFF')} alt={branding?.companyName || 'Visitor Sign-In'} />
        <h1>Admin sign in</h1>
        <label className="a-field">Email<input className="a-input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
        <label className="a-field">Password<input className="a-input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
        {error && <div className="a-msg bad" role="alert">{error}</div>}
        <button className="a-btn primary" type="submit" style={{ justifyContent: 'center', height: 46 }}>Sign in</button>
      </form>
    </div>
  );
}

/** First run on a new server: bring everything across from a backup instead of starting fresh. */
function RestoreInstead({ token }) {
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const input = useRef(null);
  const pick = async (file) => {
    if (!file) return;
    setBusy(true);
    setMsg(['', 'Uploading and checking the backup…']);
    try {
      const { restoreFrom, waitForRestart } = await import('../host/Backups.jsx');
      const r = await restoreFrom(file, { setupToken: token });
      setMsg(['ok', `Backup checked (${r.counts?.businesses ?? 0} businesses). Restarting… you’ll then sign in with your usual email and password.${r.keyMismatch ? ' This server’s SECRET_KEY differs from the old one: re-enter saved email passwords afterwards.' : ''}`]);
      window.history.replaceState(null, '', '/admin');
      await waitForRestart('/admin');
    } catch (e) {
      setMsg(['bad', e.message]);
      setBusy(false);
      input.current.value = '';
    }
  };
  return (
    <div style={{ borderTop: '1px solid var(--line)', paddingTop: 14, display: 'flex', flexDirection: 'column', gap: 10, fontSize: 14 }}>
      <div>Moving from another server? <button type="button" className="a-link" disabled={busy} onClick={() => input.current?.click()}>Restore a backup</button></div>
      <input ref={input} type="file" accept=".tgz,.enc,application/gzip" hidden onChange={(e) => pick(e.target.files?.[0])} aria-label="Backup file to restore" />
      {msg && <div className={`a-msg ${msg[0]}`} role="status">{msg[1]}</div>}
    </div>
  );
}

function Setup({ onDone, token }) {
  const [f, setF] = useState({ companyName: '', name: '', email: '', password: '' });
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    setError('');
    try {
      await api('/api/auth/setup', { method: 'POST', body: { ...f, token } });
      window.history.replaceState(null, '', appPath('/admin'));
      await onDone();
    } catch (err) {
      setError(err.message);
    }
  };
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (
    <div className="a-center">
      <form className="a-auth" onSubmit={submit}>
        <VsiLogo size={44} />
        <h1>Welcome. Let’s set up</h1>
        <p className="sub" style={{ color: 'var(--muted)', fontSize: 14 }}>Create the Host Admin account (you run this platform) and name your company, the first business. You can add more businesses later in the Host console.</p>
        {!token && <div className="a-msg warn">Open this page using the setup link printed in the app container’s log (Portainer › Containers › app › Logs).</div>}
        <label className="a-field">Company name<input className="a-input" value={f.companyName} onChange={set('companyName')} required /></label>
        <label className="a-field">Your name<input className="a-input" autoComplete="name" value={f.name} onChange={set('name')} required /></label>
        <label className="a-field">Your email<input className="a-input" type="email" autoComplete="username" value={f.email} onChange={set('email')} required /></label>
        <label className="a-field">Password <span className="hint">At least 10 characters</span>
          <input className="a-input" type="password" autoComplete="new-password" minLength={10} value={f.password} onChange={set('password')} required /></label>
        {error && <div className="a-msg bad" role="alert">{error}</div>}
        <button className="a-btn primary" type="submit" style={{ justifyContent: 'center', height: 46 }}>Create admin account</button>
        {token && <RestoreInstead token={token} />}
      </form>
    </div>
  );
}

/** Small shared helpers for admin pages. */
export function Toggle({ on, onChange, label }) {
  return (
    <button type="button" role="switch" aria-checked={!!on} aria-label={label} className={`toggle ${on ? 'on' : ''}`} onClick={() => onChange(!on)}>
      <span />
    </button>
  );
}

export function Modal({ title, children, onClose }) {
  useEffect(() => {
    const esc = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

export function useFlash() {
  const [msg, setMsg] = useState(null);
  useEffect(() => {
    if (!msg || msg.kind === 'bad') return undefined;
    const t = setTimeout(() => setMsg(null), 4000);
    return () => clearTimeout(t);
  }, [msg]);
  const node = msg ? <div className={`a-msg ${msg.kind}`} role="status">{msg.text}</div> : null;
  const set = useCallback((text, kind = 'ok') => setMsg(text ? { text, kind } : null), []);
  return [node, set];
}
