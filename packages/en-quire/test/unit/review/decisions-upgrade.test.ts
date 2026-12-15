// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { initSearchSchema } from '@nullproof-studio/en-core';
import type { ResolvedConfig } from '@nullproof-studio/en-core';
import { createMcpHttpServer } from '../../../src/http-server.js';

describe('the decisions table of an earlier version', () => {
  it('gains the commit column once and keeps its rows', () => {
    const db = new Database(':memory:');
    initSearchSchema(db);
    db.exec(`CREATE TABLE review_decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, decided_at TEXT NOT NULL, root TEXT NOT NULL,
      branch TEXT NOT NULL, file TEXT NOT NULL, proposer TEXT NOT NULL, decided_by TEXT NOT NULL, decision TEXT NOT NULL, note TEXT)`);
    db.exec(`INSERT INTO review_decisions (decided_at, root, branch, file, proposer, decided_by, decision, note)
      VALUES ('2026-01-01', 'r', 'b', 'f', 'p', 'd', 'rejected', 'why')`);
    const config = {
      document_roots: {}, database: ':memory:', transport: 'streamable-http', port: 0, listen_host: '127.0.0.1',
      logging: { level: 'error', dir: null }, callers: {}, auth: { mode: 'bearer', providers: [] },
      review: { enabled: true, test_login: true, session_minutes: 30 },
    } as unknown as ResolvedConfig;
    const start = () => createMcpHttpServer({ config, db, roots: {}, realm: 't', createMcpServer: () => { throw new Error('not used'); } });
    start();
    start(); // a second start must not add it again
    expect(db.prepare('SELECT note, commit_id FROM review_decisions').all()).toEqual([{ note: 'why', commit_id: null }]);
    db.close();
  });
});
