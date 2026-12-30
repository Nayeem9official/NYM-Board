const DEFAULT_ICE_SERVERS = Object.freeze([
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
]);

/**
 * Reads optional runtime signaling & ICE configuration from Vite public env vars.
 * Never store private TURN secrets or API keys in frontend source code.
 */
export function getSignalingConfig() {
  const env = typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env : {};
  const signalingUrl = typeof env.VITE_SIGNALING_URL === 'string' ? env.VITE_SIGNALING_URL.trim() : '';

  let iceServers = [...DEFAULT_ICE_SERVERS];
  if (typeof env.VITE_TURN_URL === 'string' && env.VITE_TURN_URL.trim()) {
    iceServers = [
      ...DEFAULT_ICE_SERVERS,
      {
        urls: env.VITE_TURN_URL.trim(),
      },
    ];
  }

  return {
    signalingUrl,
    isWorkerConfigured: /^wss?:\/\//i.test(signalingUrl),
    fallbackTransport: 'local-and-broadcast',
    iceServers,
  };
}
