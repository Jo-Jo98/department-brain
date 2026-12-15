// Copyright (c) 2026 Nullproof Studio. MIT License — see LICENSE
import { chmodSync, closeSync, existsSync, openSync, statSync } from 'node:fs';
import Database from 'better-sqlite3';
import { initSearchSchema } from './schema.js';

/**
 * Open (or create) the SQLite database for search indexing.
 */
export function openDatabase(dbPath: string): Database.Database {
  keepPrivate(dbPath);
  const db = new Database(dbPath);

  // Performance pragmas
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('cache_size = -64000'); // 64 MB page cache (negative = kibibytes)
  db.pragma('mmap_size = 268435456'); // 256 MB memory-mapped I/O
  db.pragma('temp_store = MEMORY'); // Keep temp tables in memory

  initSearchSchema(db);

  return db;
}

/**
 * The database holds the text of every document and who decided what, so only
 * the server's own account may read it. Not its group either: on macOS that is
 * `staff`, which every person with an account on the machine belongs to.
 * SQLite gives its -wal and -shm files the rights of the main file.
 */
function keepPrivate(dbPath: string): void {
  if (dbPath === ':memory:' || dbPath === '') return;
  if (!existsSync(dbPath)) {
    closeSync(openSync(dbPath, 'a', 0o600));
    return;
  }
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!existsSync(file)) continue;
    if (statSync(file).mode & 0o077) chmodSync(file, 0o600);
  }
}
