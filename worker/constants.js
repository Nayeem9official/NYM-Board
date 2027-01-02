/**
 * Shared signaling constants and security response headers for the NYM Board Worker.
 * Kept in a separate module from `worker/signaling.js` because `workerd` requires
 * every export of the Worker entrypoint module to be a function, class, or ExportedHandler.
 */

export const ROOM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{3,47}$/i;
export const PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{4,80}$/;
export const REQUEST_ID_PATTERN = /^[a-zA-Z0-9_-]{8,128}$/;
export const JTI_PATTERN = /^[a-zA-Z0-9_-]{8,128}$/;
export const MAX_PEERS_PER_ROOM = 24;
export const MAX_MESSAGE_BYTES = 64 * 1024;
export const RATE_LIMIT_MAX_MESSAGES = 40;
export const RATE_LIMIT_WINDOW_MS = 5000;
export const AUTH_CHALLENGE_TIMEOUT_MS = 10000;
export const ROOM_CREATE_RATE_LIMIT_MAX = 10;
export const ROOM_CREATE_RATE_LIMIT_WINDOW_MS = 60000;
export const WS_CONNECT_RATE_LIMIT_MAX = 20;
export const WS_CONNECT_RATE_LIMIT_WINDOW_MS = 10000;
export const API_RATE_LIMIT_MAX = 40;
export const API_RATE_LIMIT_WINDOW_MS = 10000;
export const AI_RATE_LIMIT_MAX = 8;
export const AI_RATE_LIMIT_WINDOW_MS = 60000;
export const AI_MODEL_NAME = '@cf/meta/llama-3.1-8b-instruct';
export const AI_MAX_TOKENS = 350;
export const MAX_AI_PROMPT_LENGTH = 600;
export const MAX_AI_REQUEST_BYTES = 4096;
export const MAX_AI_RESPONSE_CHARS = 8000;
export const TURN_RATE_LIMIT_MAX = 10;
export const TURN_RATE_LIMIT_WINDOW_MS = 60000;
export const TURN_CREDENTIAL_TTL_SECONDS = 3600;
export const TURN_API_TIMEOUT_MS = 4000;
export const MAX_TURN_REQUEST_BYTES = 1024;
export const DEFAULT_STUN_ICE_SERVERS = Object.freeze([
  Object.freeze({ urls: 'stun:stun.cloudflare.com:3478' }),
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
]);
export const TOKEN_RESERVATION_TTL_SECONDS = 15;
export const HOST_ACTION_FRESHNESS_WINDOW_SECONDS = 60;
export const DEFAULT_INVITE_TTL_SECONDS = 3600;
export const MAX_INVITE_TTL_SECONDS = 86400;
export const INVITE_CLOCK_SKEW_SECONDS = 60;
export const PROCESSED_REQUEST_RETENTION_SECONDS = 600; // 10x freshness window
export const CONSUMED_TOKEN_RETENTION_SECONDS = 86400 * 30;
export const DEFAULT_ISSUER = 'https://nym-board-signaling.nym-tech.workers.dev';
export const ALLOWED_ORIGINS = 'https://nym-board.pages.dev,https://nayeem9official.github.io';

export const WORKER_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Cache-Control': 'no-store',
});
