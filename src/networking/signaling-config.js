export const RUNTIME_SIGNALING_STORAGE_KEY = 'nym-board:signaling-url';
export const DEFAULT_SIGNALING_URL = 'wss://nym-board-signaling.nym-tech.workers.dev';

const DEFAULT_ICE_SERVERS = Object.freeze([
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
]);

const WS_URL_PATTERN = /^wss?:\/\/[^/\s?#]+(?:\/[^\s?#]*)?$/i;
const ICE_URL_PATTERN = /^(?:stuns?|turns?):[^\s]+$/i;

export function validateSignalingUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return { valid: false, url: '', reason: 'URL must be a string.' };
  }
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { valid: true, url: '' };
  }
  if (!WS_URL_PATTERN.test(trimmed)) {
    return {
      valid: false,
      url: '',
      reason: 'Signaling URL must start with ws:// or wss:// and include a valid host.',
    };
  }
  return { valid: true, url: trimmed };
}

export function getRuntimeSignalingUrl() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const stored = window.localStorage.getItem(RUNTIME_SIGNALING_STORAGE_KEY) || '';
      const check = validateSignalingUrl(stored);
      return check.valid ? check.url : '';
    }
  } catch {
    // Ignore storage access errors in private/restricted browser modes.
  }
  return '';
}

export function saveRuntimeSignalingUrl(rawUrl) {
  const check = validateSignalingUrl(rawUrl);
  if (!check.valid) {
    return check;
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      if (check.url) {
        window.localStorage.setItem(RUNTIME_SIGNALING_STORAGE_KEY, check.url);
      } else {
        window.localStorage.removeItem(RUNTIME_SIGNALING_STORAGE_KEY);
      }
    }
  } catch {
    // Ignore storage errors; caller can still use the validated URL in-memory.
  }
  return check;
}

function parseIceUrlList(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return [];
  }
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => ICE_URL_PATTERN.test(entry));
}

/**
 * Builds WebRTC iceServers configuration from public env vars.
 * SECURITY: Never embed private or static TURN credentials in frontend code.
 * Production deployments should supply ephemeral TURN credentials issued by a
 * trusted backend endpoint (e.g. Cloudflare Calls TURN API) via runtime config.
 */
export function buildIceServers(env = {}, extraIceServers = null) {
  const customStun = parseIceUrlList(env.VITE_STUN_URLS);
  const servers =
    customStun.length > 0
      ? customStun.map((urls) => ({ urls }))
      : DEFAULT_ICE_SERVERS.map((entry) => ({ ...entry }));

  const turnUrls = [
    ...parseIceUrlList(env.VITE_TURN_URLS),
    ...parseIceUrlList(env.VITE_TURN_URL),
  ];

  for (const urls of turnUrls) {
    servers.push({ urls });
  }

  if (Array.isArray(extraIceServers)) {
    for (const candidate of extraIceServers) {
      if (!candidate || typeof candidate !== 'object') {
        continue;
      }
      const urls = Array.isArray(candidate.urls)
        ? candidate.urls.filter((u) => typeof u === 'string' && ICE_URL_PATTERN.test(u.trim()))
        : typeof candidate.urls === 'string' && ICE_URL_PATTERN.test(candidate.urls.trim())
          ? candidate.urls.trim()
          : null;
      if (!urls || (Array.isArray(urls) && urls.length === 0)) {
        continue;
      }
      const entry = { urls };
      if (typeof candidate.username === 'string' && candidate.username) {
        entry.username = candidate.username;
      }
      if (typeof candidate.credential === 'string' && candidate.credential) {
        entry.credential = candidate.credential;
      }
      servers.push(entry);
    }
  }

  return servers;
}

export function buildSignalingWebSocketUrl(baseUrl, roomId, peerId) {
  const check = validateSignalingUrl(baseUrl);
  if (!check.valid || !check.url) {
    throw new Error(check.reason || 'Signaling URL is not configured.');
  }
  const normalizedBase = check.url.endsWith('/ws') ? check.url : `${check.url}/ws`;
  const sep = normalizedBase.includes('?') ? '&' : '?';
  return `${normalizedBase}${sep}room=${encodeURIComponent(roomId)}&peerId=${encodeURIComponent(peerId)}`;
}

export function getSignalingHttpUrl(baseUrl) {
  const check = validateSignalingUrl(baseUrl);
  if (!check.valid || !check.url) {
    return '';
  }
  const withoutWs = check.url.replace(/\/ws$/i, '').replace(/\/+$/, '');
  return withoutWs.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
}

export function getSignalingUrlUpdateMessage(runtimeUrl, nextConfig) {
  if (runtimeUrl) {
    return 'Signaling URL updated';
  }
  if (nextConfig?.envSignalingUrl) {
    return 'Custom signaling URL cleared — using default signaling server';
  }
  return 'Cleared signaling URL — cross-tab mode active';
}

/**
 * Reads runtime signaling & ICE configuration from Vite public env vars and
 * optional user-supplied runtime signaling URL (localStorage).
 *
 * Precedence:
 * 1. Runtime override (explicit parameter or stored in localStorage)
 * 2. Environment variable (VITE_SIGNALING_URL)
 * 3. Default production Cloudflare Worker URL (DEFAULT_SIGNALING_URL)
 *    Note: If test overrides explicitly pass `env: {}`, the default is NOT forced.
 */
export function getSignalingConfig(overrides = {}) {
  const env =
    overrides.env ?? (typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env : {});
  const envUrl =
    typeof env.VITE_SIGNALING_URL === 'string' && env.VITE_SIGNALING_URL.trim()
      ? env.VITE_SIGNALING_URL.trim()
      : overrides.env === undefined
        ? DEFAULT_SIGNALING_URL
        : '';
  const runtimeUrl =
    overrides.signalingUrl !== undefined ? overrides.signalingUrl : getRuntimeSignalingUrl();
  const chosenRaw = runtimeUrl || envUrl;
  const urlCheck = validateSignalingUrl(chosenRaw);
  const signalingUrl = urlCheck.valid ? urlCheck.url : '';
  const iceServers = buildIceServers(env, overrides.iceServers);
  const hasTurnServer = iceServers.some((server) => {
    const list = Array.isArray(server.urls) ? server.urls : [server.urls];
    return list.some((url) => /^turns?:/i.test(url));
  });

  return {
    signalingUrl,
    envSignalingUrl: validateSignalingUrl(envUrl).url,
    isWorkerConfigured: Boolean(signalingUrl),
    fallbackTransport: 'local-and-broadcast',
    iceServers,
    hasTurnServer,
  };
}
