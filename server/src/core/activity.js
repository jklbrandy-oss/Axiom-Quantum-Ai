// Activity log: persisted events (for the dashboard feed and audits) plus a
// live broadcast on the event bus.
import { execute, query } from '../db/index.js';
import { eventBus } from './eventBus.js';
import { logger } from './logger.js';

const KEEP_EVENTS = 600;

export function logEvent({ level = 'info', category = 'system', message, meta = {}, broadcast = true }) {
  const ts = Date.now();
  const result = execute(
    'INSERT INTO events (ts, level, category, message, meta) VALUES (?, ?, ?, ?, ?)',
    [ts, level, category, message, JSON.stringify(meta)]
  );
  const row = { id: Number(result.lastInsertRowid), ts, level, category, message, meta };
  if (broadcast) eventBus.publish('event', row);
  const fn = level === 'error' ? logger.error : level === 'warn' ? logger.warn : logger.info;
  fn(`[${category}] ${message}`);
  return row;
}

export function recentEvents(limit = 50) {
  const rows = query('SELECT * FROM events ORDER BY id DESC LIMIT ?', [limit]);
  return rows.map((r) => ({ ...r, meta: parseJson(r.meta) }));
}

export function pruneEvents() {
  execute('DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT ?)', [KEEP_EVENTS]);
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}
