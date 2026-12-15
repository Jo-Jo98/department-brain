// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
/**
 * The record of decisions on proposals: who approved or rejected what, when,
 * why, and which commit it was about.
 *
 * Written where the decision is carried out, so that a decision leaves the
 * same record whether it was made on the review page or through a tool.
 */
import type Database from 'better-sqlite3';
import { getLogger } from '../shared/logger.js';

export interface Decision {
  root: string;
  branch: string;
  file: string;
  proposer: string;
  decided_by: string;
  decision: 'approved' | 'rejected';
  note: string | null;
  commit: string;
}

export function ensureDecisionsTable(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS review_decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    decided_at TEXT NOT NULL,
    root TEXT NOT NULL,
    branch TEXT NOT NULL,
    file TEXT NOT NULL,
    proposer TEXT NOT NULL,
    decided_by TEXT NOT NULL,
    decision TEXT NOT NULL,
    note TEXT,
    commit_id TEXT
  )`);
  // Databases from before the commit was recorded have no such column.
  const columns = db.prepare('PRAGMA table_info(review_decisions)').all() as { name: string }[];
  if (!columns.some((c) => c.name === 'commit_id')) db.exec('ALTER TABLE review_decisions ADD COLUMN commit_id TEXT');
}

/**
 * Record a decision that has been carried out. The log line leaves out the
 * note: a reason often quotes the document, and the log is read by people who
 * may not read the document. The note is in the table.
 *
 * The change is already merged or taken away at this point, so a database that
 * cannot be written must not make the decision look as if it had failed. It is
 * logged as an error, with everything needed to add the row by hand.
 */
export function recordDecision(db: Database.Database, d: Decision): void {
  const line = { caller: d.decided_by, root: d.root, branch: d.branch, file: d.file, proposer: d.proposer, commit: d.commit };
  getLogger().info(`proposal:${d.decision}`, line);
  try {
    ensureDecisionsTable(db);
    db.prepare(
      `INSERT INTO review_decisions (decided_at, root, branch, file, proposer, decided_by, decision, note, commit_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(new Date().toISOString(), d.root, d.branch, d.file, d.proposer, d.decided_by, d.decision, d.note, d.commit);
  } catch (err) {
    getLogger().error('proposal:decision-not-recorded', { ...line, decision: d.decision, error: err instanceof Error ? err.message : String(err) });
  }
}
