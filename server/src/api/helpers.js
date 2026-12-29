// Small helpers shared by API route modules.
export function wrap(handler) {
  return (req, res, next) => {
    Promise.resolve()
      .then(() => handler(req, res, next))
      .catch(next);
  };
}

export function num(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function int(value, fallback, min = -Infinity, max = Infinity) {
  const n = num(value, fallback);
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

export function requireSymbol(provider, rawSymbol) {
  const symbol = String(rawSymbol || '').toUpperCase();
  const token = provider.getToken(symbol);
  if (!token) throw httpError(404, `Unknown symbol "${rawSymbol}". Tracked symbols: ${provider.getTokens().map((t) => t.symbol).join(', ')}`, 'UNKNOWN_SYMBOL');
  return { symbol, token };
}
