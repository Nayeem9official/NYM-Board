const ICE_URL_PATTERN = /^(?:stuns?|turns?):[^\s]+$/i;

export const ICE_FETCH_TIMEOUT_MS = 2500;
export const ICE_CACHE_REFRESH_BUFFER_SECONDS = 300;
export const ICE_FALLBACK_COOLDOWN_MS = 15000;

export const DEFAULT_FALLBACK_ICE_SERVERS = Object.freeze([
  Object.freeze({ urls: 'stun:stun.cloudflare.com:3478' }),
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
]);

export function cloneIceServers(servers) {
  if (!Array.isArray(servers)) {
    return [];
  }
  return servers.map((entry) => ({
    ...entry,
    urls: Array.isArray(entry.urls) ? [...entry.urls] : entry.urls,
  }));
}

export function sanitizeClientIceServers(rawServers) {
  if (!Array.isArray(rawServers)) {
    return [];
  }
  const clean = [];
  for (const item of rawServers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    let urls = null;
    if (typeof item.urls === 'string') {
      const trimmed = item.urls.trim();
      if (ICE_URL_PATTERN.test(trimmed)) {
        urls = trimmed;
      }
    } else if (Array.isArray(item.urls)) {
      const filtered = item.urls
        .filter((u) => typeof u === 'string' && ICE_URL_PATTERN.test(u.trim()))
        .map((u) => u.trim())
        .slice(0, 8);
      if (filtered.length > 0) {
        urls = filtered;
      }
    }
    if (!urls) {
      continue;
    }
    const entry = { urls };
    if (typeof item.username === 'string' && item.username) {
      entry.username = item.username;
    }
    if (typeof item.credential === 'string' && item.credential) {
      entry.credential = item.credential;
    }
    clean.push(entry);
    if (clean.length >= 16) {
      break;
    }
  }
  return clean;
}

export function hasTurnIceServer(iceServers) {
  if (!Array.isArray(iceServers)) {
    return false;
  }
  return iceServers.some((server) => {
    const list = Array.isArray(server?.urls) ? server.urls : [server?.urls];
    return list.some((url) => typeof url === 'string' && /^turns?:/i.test(url.trim()));
  });
}

function resolveFallbackServers(baseIceServers = null, extraIceServers = null) {
  const sanitizedBase = sanitizeClientIceServers(baseIceServers);
  const sanitizedExtra = sanitizeClientIceServers(extraIceServers);
  const merged = [...sanitizedBase, ...sanitizedExtra];
  if (merged.length > 0) {
    return merged;
  }
  return cloneIceServers(DEFAULT_FALLBACK_ICE_SERVERS);
}

/**
 * Fetches and caches ephemeral WebRTC ICE/TURN credentials from `POST /turn-credentials`
 * with a fast 2.5s timeout, request coalescing, and automatic public STUN fallback.
 */
export class IceCredentialsManager {
  constructor() {
    this._cache = new Map();
    this._inflight = new Map();
  }

  getCached(httpBaseUrl, nowMs = Date.now()) {
    const key = String(httpBaseUrl || '').trim().replace(/\/+$/, '');
    if (!key) {
      return null;
    }
    const entry = this._cache.get(key);
    if (!entry) {
      return null;
    }
    if (nowMs >= entry.refreshAt) {
      return null;
    }
    return {
      iceServers: cloneIceServers(entry.iceServers),
      hasTurnServer: entry.hasTurnServer,
      fallback: entry.fallback,
      ttl: entry.ttl,
      expiresAt: entry.expiresAt,
      refreshAt: entry.refreshAt,
      source: entry.source,
      fromCache: true,
    };
  }

  clearCache(httpBaseUrl = '') {
    const key = String(httpBaseUrl || '').trim().replace(/\/+$/, '');
    if (!key) {
      this._cache.clear();
      return;
    }
    this._cache.delete(key);
  }

  async getIceServers({
    httpBaseUrl = '',
    roomId = '',
    baseIceServers = null,
    extraIceServers = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = ICE_FETCH_TIMEOUT_MS,
    forceRefresh = false,
    now = () => Date.now(),
  } = {}) {
    const baseUrl = String(httpBaseUrl || '').trim().replace(/\/+$/, '');
    const fallbackServers = resolveFallbackServers(baseIceServers, extraIceServers);

    const makeFallbackResult = (source = 'stun-fallback') => ({
      iceServers: cloneIceServers(fallbackServers),
      hasTurnServer: hasTurnIceServer(fallbackServers),
      fallback: true,
      ttl: 0,
      expiresAt: 0,
      refreshAt: now() + ICE_FALLBACK_COOLDOWN_MS,
      source,
      fromCache: false,
    });

    if (!baseUrl || typeof fetchImpl !== 'function') {
      return makeFallbackResult('stun-fallback');
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return makeFallbackResult('offline-stun-fallback');
    }

    if (!forceRefresh) {
      const cached = this.getCached(baseUrl, now());
      if (cached) {
        return cached;
      }
    }

    if (!forceRefresh && this._inflight.has(baseUrl)) {
      return this._inflight.get(baseUrl).then((res) => ({
        ...res,
        iceServers: cloneIceServers(res.iceServers),
      }));
    }

    const requestPromise = (async () => {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer =
        controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;

      try {
        const payload = roomId ? { roomId } : {};
        const response = await fetchImpl(`${baseUrl}/turn-credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          credentials: 'omit',
          ...(controller ? { signal: controller.signal } : {}),
        });

        if (!response || !response.ok) {
          const fallbackResult = makeFallbackResult('http-error-stun-fallback');
          this._cache.set(baseUrl, fallbackResult);
          return fallbackResult;
        }

        const data = await response.json().catch(() => null);
        const sanitized = sanitizeClientIceServers(data?.iceServers);
        if (sanitized.length === 0) {
          const fallbackResult = makeFallbackResult('empty-stun-fallback');
          this._cache.set(baseUrl, fallbackResult);
          return fallbackResult;
        }

        const extraClean = sanitizeClientIceServers(extraIceServers);
        const combinedServers = [...sanitized, ...extraClean];
        const fetchedAt = now();
        const isFallback = Boolean(data?.fallback);
        const rawTtl = Number(data?.ttl);
        const ttl = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : 3600;
        const expiresAt =
          Number.isFinite(Number(data?.expiresAt)) && Number(data.expiresAt) > 0
            ? Number(data.expiresAt)
            : Math.floor(fetchedAt / 1000) + ttl;

        const cacheLifetimeMs = isFallback
          ? Math.min(ICE_FALLBACK_COOLDOWN_MS, ttl * 1000)
          : Math.max(
              1000,
              (ttl > ICE_CACHE_REFRESH_BUFFER_SECONDS
                ? ttl - ICE_CACHE_REFRESH_BUFFER_SECONDS
                : Math.floor(ttl * 0.8)) * 1000,
            );

        const result = {
          iceServers: combinedServers,
          hasTurnServer: hasTurnIceServer(combinedServers),
          fallback: isFallback,
          ttl,
          expiresAt,
          refreshAt: fetchedAt + cacheLifetimeMs,
          source: isFallback ? 'worker-stun-fallback' : 'cloudflare-turn',
          fromCache: false,
        };
        this._cache.set(baseUrl, result);
        return {
          ...result,
          iceServers: cloneIceServers(result.iceServers),
        };
      } catch {
        const fallbackResult = makeFallbackResult('network-stun-fallback');
        this._cache.set(baseUrl, fallbackResult);
        return fallbackResult;
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
        }
        if (this._inflight.get(baseUrl) === requestPromise) {
          this._inflight.delete(baseUrl);
        }
      }
    })();

    this._inflight.set(baseUrl, requestPromise);
    return requestPromise;
  }
}

export const sharedIceCredentialsManager = new IceCredentialsManager();

export function fetchEphemeralIceServers(options = {}) {
  return sharedIceCredentialsManager.getIceServers(options);
}
