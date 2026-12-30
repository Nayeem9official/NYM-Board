const FALLBACK_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

function randomToken(length) {
  const bytes = new Uint8Array(length);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }

  let output = '';
  for (let i = 0; i < length; i += 1) {
    output += FALLBACK_ALPHABET[bytes[i] % FALLBACK_ALPHABET.length];
  }
  return output;
}

export function createId(prefix = 'obj') {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${randomToken(10)}`;
}

export function createRoomId() {
  return `${randomToken(4)}-${randomToken(4)}-${randomToken(4)}`;
}
