// Security helpers.
// Policy: the platform never asks for, accepts, or stores private keys or
// wallet seed phrases. Any payload that looks like secret key material is
// rejected before it reaches a handler.

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(seed|secret|private)[ _-]?(phrase|key)\b/i,
  /\bmnemonic\b/i,
];

// Heuristic: 12/24 space-separated lowercase dictionary-style words.
const MNEMONIC_WORDS = /\b([a-z]{3,10}\s+){11,23}[a-z]{3,10}\b/;

// Solana secret keys are commonly exported as 64-number JSON arrays.
const B64_ARRAY_KEY = /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/;

// Base58 strings of 80+ chars are key-like; real Solana addresses are ~32-44.
const LONG_BASE58 = /\b[1-9A-HJ-NP-Za-km-z]{80,}\b/;

export function findSecretMaterial(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(value)) return pattern.source;
    }
    if (MNEMONIC_WORDS.test(value)) return 'mnemonic-like phrase';
    if (B64_ARRAY_KEY.test(value)) return 'key-like numeric array';
    if (LONG_BASE58.test(value)) return 'long key-like string';
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findSecretMaterial(item);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const [key, val] of Object.entries(value)) {
      if (/^(privateKey|secretKey|seedPhrase|mnemonic|secret|keypair)$/i.test(key)) return `forbidden field "${key}"`;
      const hit = findSecretMaterial(val);
      if (hit) return hit;
    }
  }
  return null;
}

export function assertNoSecretMaterial(payload) {
  const hit = findSecretMaterial(payload);
  if (hit) {
    const error = new Error(`Rejected: payload appears to contain secret key material (${hit}). AXIOM QUANTUM AI never accepts private keys or seed phrases.`);
    error.status = 400;
    error.code = 'SECRET_MATERIAL_REJECTED';
    throw error;
  }
}

export function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (!req.path.startsWith('/api/')) res.setHeader('X-XSS-Protection', '0');
  next();
}

export function redactAddress(address) {
  if (typeof address !== 'string' || address.length <= 12) return address;
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}
