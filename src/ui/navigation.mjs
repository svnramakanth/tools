import { useMemo, useSyncExternalStore } from 'react';

const navigationEvent = 'tools:navigate';

function subscribe(listener) {
  window.addEventListener('popstate', listener);
  window.addEventListener(navigationEvent, listener);
  return () => {
    window.removeEventListener('popstate', listener);
    window.removeEventListener(navigationEvent, listener);
  };
}

export function useLocation() {
  const href = useSyncExternalStore(subscribe, () => window.location.href, () => 'http://localhost/');
  return useMemo(() => new URL(href), [href]);
}

export function toolUrl(base, segments = [], params = {}) {
  const path = `${base.replace(/\/+$/, '')}/${segments.map(encodeURIComponent).join('/')}`;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value != null && value !== '') query.set(key, String(value));
  }
  return query.size ? `${path}?${query}` : path;
}

export function toolSegments(pathname, base) {
  const prefix = base.replace(/\/+$/, '');
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return [];
  return pathname.slice(prefix.length).split('/').filter(Boolean).map((segment) => {
    try { return decodeURIComponent(segment); } catch { return ''; }
  });
}

export function navigateTo(to, { replace = false, state = null } = {}) {
  const next = new URL(to, window.location.href);
  if (next.origin !== window.location.origin || next.href === window.location.href) return;
  const token = new URL(window.location.href).searchParams.get('token');
  if (token) localStorage.setItem('tools.authToken', token);
  window.history[replace ? 'replaceState' : 'pushState'](state, '', next.href);
  window.dispatchEvent(new Event(navigationEvent));
}

export function followLink(event, to, options) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  navigateTo(to, options);
}
