// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
/**
 * The names of callers, for people to read.
 *
 * A caller is identified by an id that never changes (under Microsoft Entra
 * ID, the object id). That is right for deciding things and wrong for a
 * person reading a queue or a line of history. So the name from each
 * verified sign-in is remembered here, keyed by the id, and shown beside it.
 *
 * Only two places write to this table: the tool door, after it has verified
 * a token, and the review page, after a sign-in. Nothing an agent sends can
 * set a name. A name is never used to decide anything.
 */
import type Database from 'better-sqlite3';
import type { CallerIdentity } from './types.js';

/**
 * Can this id be used as a caller id?
 *
 * A caller id becomes one segment of a proposal branch name
 * (`propose/<id>/<path>/<time>`) and one line of a commit message, and the
 * branch name is later parsed to learn who proposed. An id with a `/` in it
 * would be read back as a different, shorter id, and the rule against
 * approving your own change compares against that. An id with a line break
 * could add lines to a commit message. So an id must start with a letter or
 * digit and hold only letters, digits and `. _ @ + = -`, up to 128 characters.
 * Object ids, usernames, email addresses and ordinary subject values all fit.
 */
export function isUsableCallerId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._@+=-]{0,127}$/.test(id)
    && !id.includes('..') && !id.endsWith('.') && !id.endsWith('.lock');
}

const ready = new WeakSet<Database.Database>();

function ensure(db: Database.Database): void {
  if (ready.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS caller_names (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    seen_at TEXT NOT NULL
  )`);
  ready.add(db);
}

/** Ids are compared without regard to case or surrounding space, as elsewhere. */
const key = (id: string): string => id.trim().toLowerCase();

/** Remember the name a verified caller signed in with. Does nothing when there is no name. */
export function rememberCallerName(
  db: Database.Database | undefined,
  caller: Pick<CallerIdentity, 'id' | 'name'>,
): void {
  if (!db || !caller.name) return;
  try {
    ensure(db);
    db.prepare(
      `INSERT INTO caller_names (id, name, seen_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, seen_at = excluded.seen_at`,
    ).run(key(caller.id), caller.name, new Date().toISOString());
  } catch {
    // The name is for display. Failing to store it must never fail a request.
  }
}

/** The last name seen for a caller id, if any. */
export function callerNameOf(db: Database.Database | undefined, id: string): string | undefined {
  if (!db) return undefined;
  try {
    ensure(db);
    const row = db.prepare(`SELECT name FROM caller_names WHERE id = ?`).get(key(id)) as { name: string } | undefined;
    return row?.name;
  } catch {
    return undefined;
  }
}

/** "id (name)" when a name is known and adds something, otherwise the id alone. */
export function describeCaller(id: string, name?: string): string {
  return name && key(name) !== key(id) ? `${id} (${name})` : id;
}
