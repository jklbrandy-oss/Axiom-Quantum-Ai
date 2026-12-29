// SQLite access layer built on Node's native `node:sqlite` module.
// Uses a single local database file inside this project's /data folder.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config/index.js';
import { migrations } from './schema.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('db');
let db = null;

function normalize(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value !== null && typeof value === 'object') return JSON.stringify(value);
  return value;
}

export function getDb() {
  if (db) return db;
  fs.mkdirSync(config.paths.dataDir, { recursive: true });
  db = new DatabaseSync(config.paths.dbFile);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  log.info(`SQLite ready at ${path.relative(config.paths.projectRoot, config.paths.dbFile)}`);
  return db;
}

export function query(sql, params = []) {
  const stmt = getDb().prepare(sql);
  const rows = stmt.all(...params.map(normalize));
  return rows.map((row) => ({ ...row }));
}

export function queryOne(sql, params = []) {
  const stmt = getDb().prepare(sql);
  const row = stmt.get(...params.map(normalize));
  return row ? { ...row } : null;
}

export function execute(sql, params = []) {
  return getDb().prepare(sql).run(...params.map(normalize));
}

export function transaction(fn) {
  const conn = getDb();
  conn.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    conn.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      conn.exec('ROLLBACK');
    } catch {
      /* ignore rollback failure */
    }
    throw error;
  }
}

export function migrate() {
  const conn = getDb();
  conn.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`);
  const applied = new Set(conn.prepare('SELECT version FROM schema_migrations').all().map((r) => Number(r.version)));
  for (const migration of migrations) {
    if (applied.has(migration.version)) continue;
    transaction(() => {
      conn.exec(migration.sql);
      conn.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        Date.now()
      );
    });
    log.info(`Applied migration ${migration.version}: ${migration.name}`);
  }
}

export function closeDb() {
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    db = null;
  }
}
