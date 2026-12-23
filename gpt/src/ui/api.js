export function apiUrl(runtime, path) { return `${String(runtime.apiBasePath).replace(/\/+$/, '')}${path}`; }

export function getAuthHeaders() {
  if (typeof window === 'undefined') return {};
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('token') || '';
    if (fromUrl) localStorage.setItem('tools.authToken', fromUrl);
    const token = fromUrl || localStorage.getItem('tools.authToken') || '';
    return token ? { 'x-tools-auth': token } : {};
  } catch {
    return {};
  }
}

export async function api(runtime, path, options = {}) {
  const response = await fetch(apiUrl(runtime, path), {
    ...options,
    headers: {
      ...getAuthHeaders(),
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) throw new Error(payload.error || `Request failed with HTTP ${response.status}`);
  return payload;
}

export async function streamApi(runtime, path, body, { signal, onEvent }) {
  const response = await fetch(apiUrl(runtime, path), {
    method: 'POST',
    headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || `Request failed with HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) if (line.trim()) onEvent(JSON.parse(line));
  }
  if (buffer.trim()) onEvent(JSON.parse(buffer));
}
