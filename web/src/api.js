import { apiUrl } from './tenant.js';

export class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api(path, { method = 'GET', body, headers = {}, raw = false } = {}) {
  let res;
  try {
    res = await fetch(apiUrl(path), {
      method,
      credentials: 'same-origin',
      headers: {
        ...(body !== undefined && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('Can’t reach the server. Check the network connection.', 0, 'offline');
  }
  if (raw) return res;
  const data = res.headers.get('content-type')?.includes('application/json') ? await res.json().catch(() => null) : null;
  if (!res.ok) {
    // Signed out (session ended, password changed elsewhere, restored backup): show the sign-in page.
    if (res.status === 401 && /^\/api\/(admin|host)\//.test(path)) window.dispatchEvent(new Event('vs-signed-out'));
    if (res.status >= 500 && !data?.error) {
      throw new ApiError(`The server had a problem (HTTP ${res.status}). Try again in a moment; if it keeps happening, check the app’s log.`, res.status, 'server');
    }
    throw new ApiError(data?.error || `Request failed (${res.status})`, res.status, data?.code);
  }
  return data;
}

export const fmtTime = (d) => (d ? new Date(d).toLocaleTimeString('en-NZ', { hour: 'numeric', minute: '2-digit' }) : '');
export const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
export const fmtDateTime = (d) => (d ? `${new Date(d).toLocaleDateString('en-NZ', { weekday: 'short', day: 'numeric', month: 'short' })}, ${fmtTime(d)}` : '');
export const initials = (name = '') => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
