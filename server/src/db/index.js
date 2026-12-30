// SQLite access layer built on Node's native `node:sqlite` module.
// The database file lives in config.paths.dataDir, which honours AXIOM_DATA_DIR
// and is proven writable at boot (config/index.js falls back to <project>/data
// then the OS temp dir when the configured path cannot be created - e.g. a
// Render persistent disk at /var/data that is not attached, where mkdir would
// hit EACCES for the unprivileged app user). A missing disk therefore degrades
// to ephemeral storage with a warning instead of crashing the start command.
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
  try {
    fs.mkdirSync(config.paths.dataDir, { recursive: true });
    db = new DatabaseSync(config.paths.dbFile);
  } catch (error) {
    log.error(
      `Cannot open SQLite database at ${config.paths.dbFile} (data dir ${config.paths.dataDir}, ` +
        `from ${process.env.AXIOM_DATA_DIR ? 'AXIOM_DATA_DIR' : 'project default'}): ${error?.message}`
    );
    throw error;
  }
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
