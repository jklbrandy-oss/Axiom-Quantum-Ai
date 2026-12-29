// Lightweight structured logger.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[(process.env.AXIOM_LOG_LEVEL || 'info').toLowerCase()] ?? LEVELS.info;

function emit(level, scope, message, meta) {
  if (LEVELS[level] < threshold) return;
  const ts = new Date().toISOString();
  const suffix = meta === undefined ? '' : ` ${safeJson(meta)}`;
  const line = `${ts} [${level.toUpperCase()}] [${scope}] ${message}${suffix}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function createLogger(scope = 'app') {
  return {
    debug: (msg, meta) => emit('debug', scope, msg, meta),
    info: (msg, meta) => emit('info', scope, msg, meta),
    warn: (msg, meta) => emit('warn', scope, msg, meta),
    error: (msg, meta) => emit('error', scope, msg, meta),
    child: (sub) => createLogger(`${scope}:${sub}`),
  };
}

export const logger = createLogger('axiom');
