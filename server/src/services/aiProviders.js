// AI provider registry + DeepSeek chat transport.
//
// One place that knows which AI providers exist ("deepseek", "heuristic"), how
// to reach the DeepSeek chat-completions endpoint and how to fail safely:
//   - timeout + bounded retries with backoff (only for 429/5xx/network/timeout)
//   - hard failures (401/403/402) are classified and trip a cooldown so a bad
//     key never hammers the API
//   - every caller (new-listing desk review, scanner/strategy analyst, insight
//     writer) falls back to the deterministic local heuristic on any error.
//
// The API key is read from env only (DEEPSEEK_API_KEY, legacy alias
// AXIOM_AI_API_KEY) and is never logged, persisted or returned by an endpoint.
// Nothing here can touch live trading: this module only builds chat requests.
import { config, AI_PROVIDER_IDS, normalizeAiProvider } from '../config/index.js';
import { createLogger } from '../core/logger.js';

export { AI_PROVIDER_IDS, normalizeAiProvider };

const log = createLogger('ai:providers');

export const HEURISTIC_MODEL = 'axiom-quantum-local';
export const DEEPSEEK_DEFAULT_MODEL = 'deepseek-chat';

// Cooldown windows for the circuit breaker.
const DEGRADE_HARD_MS = 5 * 60_000; // bad key / no balance -> stop calling
const DEGRADE_RATE_MS = 30_000; // 429 burst
const DEGRADE_SOFT_MS = 60_000; // repeated transient failures
const SOFT_FAILURE_LIMIT = 3;

export class AiCallError extends Error {
  constructor(code, message, { status = 0, retryable = false, attempts = 1, latencyMs = 0 } = {}) {
    super(message);
    this.name = 'AiCallError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.attempts = attempts;
    this.latencyMs = latencyMs;
  }
}

export function deepSeekKey() {
  return String(process.env.DEEPSEEK_API_KEY || process.env.AXIOM_AI_API_KEY || '').trim();
}

export function deepSeekKeyConfigured() {
  return Boolean(deepSeekKey());
}

export function heuristicModel() {
  return config.ai.model || HEURISTIC_MODEL;
}

export function deepseekModel() {
  return config.ai.deepseek.model || DEEPSEEK_DEFAULT_MODEL;
}

// Transport health (shared by every DeepSeek caller).
const state = {
  calls: 0,
  successes: 0,
  failures: 0,
  consecutiveFailures: 0,
  degradedUntil: 0,
  degradedReason: null,
  lastError: null,
  lastErrorCode: null,
  lastFailureAt: null,
  lastSuccessAt: null,
};

function markDegraded(ms, reason) {
  const until = Date.now() + ms;
  if (until > state.degradedUntil) {
    state.degradedUntil = until;
    state.degradedReason = reason;
  }
}

function clearDegraded() {
  state.degradedUntil = 0;
  state.degradedReason = null;
}

export function isDegraded(now = Date.now()) {
  return now < state.degradedUntil;
}

export function transportStatus() {
  const degraded = isDegraded();
  return {
    calls: state.calls,
    successes: state.successes,
    failures: state.failures,
    consecutiveFailures: state.consecutiveFailures,
    degraded,
    degradedUntil: degraded ? state.degradedUntil : null,
    degradedReason: degraded ? state.degradedReason : null,
    lastError: state.lastError,
    lastErrorCode: state.lastErrorCode,
    lastFailureAt: state.lastFailureAt,
    lastSuccessAt: state.lastSuccessAt,
  };
}

// Test/diagnostic hook: forget cooldown state (used by scripts and tests).
export function resetTransportState() {
  state.consecutiveFailures = 0;
  clearDegraded();
  state.lastError = null;
  state.lastErrorCode = null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function retryAfterMs(response) {
  const header = response?.headers?.get?.('retry-after');
  if (!header) return 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(3000, seconds * 1000);
  return 0;
}

function snippet(text, max = 180) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function classifyStatus(status) {
  if (status === 401 || status === 403) return 'DEEPSEEK_UNAUTHORIZED';
  if (status === 402) return 'DEEPSEEK_PAYMENT_REQUIRED';
  if (status === 429) return 'DEEPSEEK_RATE_LIMITED';
  return 'DEEPSEEK_HTTP';
}

function wrapNetworkError(error, attempt, started) {
  const latencyMs = Date.now() - started;
  const name = error?.name || '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new AiCallError('DEEPSEEK_TIMEOUT', 'DeepSeek request timed out', { retryable: true, attempts: attempt, latencyMs });
  }
  return new AiCallError('DEEPSEEK_NETWORK', `DeepSeek request failed: ${snippet(error?.message, 140) || 'network error'}`, {
    retryable: true,
    attempts: attempt,
    latencyMs,
  });
}

/**
 * Calls the DeepSeek chat-completions endpoint in JSON mode and returns the raw
 * assistant message. Throws AiCallError (never a bare Error) on failure.
 */
export async function deepseekChatJson({
  system,
  user,
  messages,
  maxTokens = 320,
  temperature = 0.1,
  model,
  timeoutMs,
  retries,
  label = 'analyst',
} = {}) {
  const key = deepSeekKey();
  if (!key) {
    throw new AiCallError('DEEPSEEK_MISSING_KEY', 'DEEPSEEK_API_KEY is not configured', { retryable: false });
  }

  const ds = config.ai.deepseek;
  const endpoint = process.env.DEEPSEEK_ENDPOINT || ds.endpoint;
  const useModel = model || deepseekModel();
  const useTimeout = clampInt(timeoutMs, ds.timeoutMs, 2000, 30_000);
  const maxRetries = clampInt(retries, ds.retries, 0, 3);
  const baseBackoff = clampInt(ds.backoffMs, 400, 100, 3000);

  const payloadMessages =
    Array.isArray(messages) && messages.length
      ? messages
      : [
          { role: 'system', content: String(system || '') },
          { role: 'user', content: String(user || '') },
        ];

  const started = Date.now();
  let attempt = 0;
  let lastError = null;

  state.calls += 1;

  while (attempt <= maxRetries) {
    attempt += 1;
    let waitMs = 0;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          model: useModel,
          messages: payloadMessages,
          temperature,
          max_tokens: maxTokens,
          response_format: { type: 'json_object' },
          stream: false,
        }),
        signal: AbortSignal.timeout(useTimeout),
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        const code = classifyStatus(response.status);
        const retryable = response.status === 429 || response.status >= 500;
        waitMs = retryable ? retryAfterMs(response) : 0;
        throw new AiCallError(code, `DeepSeek HTTP ${response.status}${bodyText ? `: ${snippet(bodyText, 140)}` : ''}`, {
          status: response.status,
          retryable,
          attempts: attempt,
          latencyMs: Date.now() - started,
        });
      }

      const body = await response.json();
      const content = body?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        throw new AiCallError('DEEPSEEK_PARSE', 'DeepSeek returned an empty message', {
          retryable: false,
          attempts: attempt,
          latencyMs: Date.now() - started,
        });
      }

      state.successes += 1;
      state.consecutiveFailures = 0;
      state.lastSuccessAt = Date.now();
      clearDegraded();
      return {
        content,
        model: useModel,
        latencyMs: Date.now() - started,
        attempts: attempt,
        usage: body?.usage ?? null,
      };
    } catch (error) {
      const err = error instanceof AiCallError ? error : wrapNetworkError(error, attempt, started);
      err.attempts = attempt;
      err.latencyMs = err.latencyMs || Date.now() - started;
      lastError = err;

      if (!err.retryable || attempt > maxRetries) break;

      const backoff = waitMs > 0 ? waitMs : Math.min(3000, baseBackoff * 3 ** (attempt - 1));
      log.debug(`${label}: retrying after ${err.code}`, { attempt, backoff });
      await sleep(backoff);
    }
  }

  state.failures += 1;
  state.consecutiveFailures += 1;
  state.lastError = lastError.message;
  state.lastErrorCode = lastError.code;
  state.lastFailureAt = Date.now();

  if (lastError.code === 'DEEPSEEK_UNAUTHORIZED' || lastError.code === 'DEEPSEEK_PAYMENT_REQUIRED') {
    markDegraded(DEGRADE_HARD_MS, lastError.message);
  } else if (lastError.code === 'DEEPSEEK_RATE_LIMITED') {
    markDegraded(DEGRADE_RATE_MS, lastError.message);
  } else if (state.consecutiveFailures >= SOFT_FAILURE_LIMIT) {
    markDegraded(DEGRADE_SOFT_MS, lastError.message);
  }

  log.warn(`${label}: DeepSeek call failed`, { code: lastError.code, status: lastError.status, attempts: lastError.attempts });
  throw lastError;
}

function stripFences(text) {
  return String(text)
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/i, '')
    .trim();
}

/**
 * Parses a DeepSeek JSON-mode answer and runs a strict validator.
 * `validate(object)` must return the normalised value or throw an Error.
 * Any problem surfaces as AiCallError('DEEPSEEK_PARSE') so callers can fall
 * back to the deterministic heuristic without a second error path.
 */
export function parseStructuredJson(content, validate) {
  const cleaned = stripFences(content);
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end <= start) {
      throw new AiCallError('DEEPSEEK_PARSE', 'DeepSeek response was not valid JSON', { retryable: false });
    }
    try {
      parsed = JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      throw new AiCallError('DEEPSEEK_PARSE', 'DeepSeek response was not valid JSON', { retryable: false });
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AiCallError('DEEPSEEK_PARSE', 'DeepSeek response was not a JSON object', { retryable: false });
  }
  if (typeof validate !== 'function') return { raw: parsed, value: parsed };
  try {
    return { raw: parsed, value: validate(parsed) };
  } catch (error) {
    throw new AiCallError('DEEPSEEK_PARSE', `DeepSeek response failed validation: ${snippet(error?.message, 160)}`, { retryable: false });
  }
}

/** Effective provider state for the runtime selector, health checks and UI. */
export function aiProviderStatus({ requested } = {}) {
  const requestedProvider = normalizeAiProvider(requested ?? config.ai.provider);
  const keyConfigured = deepSeekKeyConfigured();

  if (requestedProvider !== 'deepseek') {
    return {
      provider: 'heuristic',
      requestedProvider: 'heuristic',
      model: heuristicModel(),
      mode: 'heuristic-local',
      externalConfigured: false,
      keyConfigured,
      fallback: false,
      fallbackReason: null,
    };
  }
  if (!keyConfigured) {
    return {
      provider: 'heuristic',
      requestedProvider: 'deepseek',
      model: heuristicModel(),
      mode: 'deepseek-fallback-heuristic',
      externalConfigured: false,
      keyConfigured: false,
      fallback: true,
      fallbackReason: 'DEEPSEEK_API_KEY is not configured',
    };
  }
  if (isDegraded()) {
    return {
      provider: 'heuristic',
      requestedProvider: 'deepseek',
      model: heuristicModel(),
      mode: 'deepseek-fallback-heuristic',
      externalConfigured: true,
      keyConfigured: true,
      fallback: true,
      fallbackReason: state.degradedReason || 'DeepSeek temporarily degraded',
    };
  }
  return {
    provider: 'deepseek',
    requestedProvider: 'deepseek',
    model: deepseekModel(),
    mode: 'deepseek-live',
    externalConfigured: true,
    keyConfigured: true,
    fallback: false,
    fallbackReason: null,
  };
}

/** Provider registry rows for the Settings dropdown and /api/providers. */
export function listAiProviders() {
  return AI_PROVIDER_IDS.map((id) => {
    const external = id === 'deepseek';
    const keyConfigured = external ? deepSeekKeyConfigured() : false;
    return {
      id,
      label: external ? 'DeepSeek' : 'Heuristic Analyst',
      category: 'ai',
      description: external
        ? 'DeepSeek chat-completions analyst (JSON mode) with local heuristic fallback.'
        : 'Deterministic local analyst - no external calls.',
      model: external ? deepseekModel() : heuristicModel(),
      requiresKey: external,
      keyConfigured,
      configured: external ? keyConfigured : true,
    };
  });
}
