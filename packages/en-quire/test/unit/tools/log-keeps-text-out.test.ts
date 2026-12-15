// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
//
// Whoever runs the server reads its log. They may not be allowed to read the
// documents, so the text of a document must not reach the log.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type Database from 'better-sqlite3';
import '../../../src/parsers/markdown-parser.js';
import type { ToolContext, ResolvedConfig, RootContext } from '@nullproof-studio/en-core';
import { GitOperations, getLogger, initLogger, openDatabase, wrapHandler } from '@nullproof-studio/en-core';
import { handleDocInsertText } from '../../../src/tools/write/doc-insert-text.js';
import { handleDocFindReplace } from '../../../src/tools/write/doc-find-replace.js';
import { handleDocAppendSection } from '../../../src/tools/write/doc-append-section.js';

const SECRET = 'WOMBATCASE';
let dir: string;
let logs: string;
let db: Database.Database;
let ctx: ToolContext;

beforeEach(() => {
  vi.spyOn(console._stderr as NodeJS.WriteStream, 'write').mockReturnValue(true);
  dir = mkdtempSync(join(tmpdir(), 'log-text-'));
  logs = mkdtempSync(join(tmpdir(), 'log-text-logs-'));
  writeFileSync(join(dir, 'case.md'), `# Case\n\n## Facts\n\nThe matter of ${SECRET} is open.\n`);
  db = openDatabase(join(logs, 'index.db'));
  const config = {
    document_roots: { hr: { name: 'hr', path: dir, git: { enabled: false } } },
    database: ':memory:', transport: 'stdio', port: 0,
    search: { sync_on_start: 'blocking', batch_size: 100, semantic: { enabled: false } },
    logging: { level: 'debug', dir: logs }, callers: {}, require_read_before_write: false,
  } as unknown as ResolvedConfig;
  const roots: Record<string, RootContext> = { hr: { root: config.document_roots.hr, git: new GitOperations(dir, false) } };
  ctx = { config, roots, db, caller: { id: 'sam', scopes: [{ path: '**', permissions: ['read', 'write', 'search'] }] } };
  initLogger({ level: 'debug', dir: logs });
});
afterEach(() => {
  initLogger();
  vi.restoreAllMocks();
  db.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(logs, { recursive: true, force: true });
});

const log = () => readFileSync(join(logs, 'combined.log'), 'utf8');

describe('the log', () => {
  it('names the document and the operation of an edit, not the text it was anchored to', async () => {
    const insert = wrapHandler('doc_insert_text', ctx, handleDocInsertText as never) as (a: unknown) => Promise<{ isError?: boolean }>;
    const replace = wrapHandler('doc_find_replace', ctx, handleDocFindReplace as never) as typeof insert;
    const append = wrapHandler('doc_append_section', ctx, handleDocAppendSection as never) as typeof insert;
    const ok = await insert({ file: 'hr/case.md', anchor: `The matter of ${SECRET} is open.`, content: `${SECRET} again.`, position: 'after' });
    const miss = await insert({ file: 'hr/case.md', anchor: `No such ${SECRET} here`, content: 'x', position: 'after' });
    const swapped = await replace({ file: 'hr/case.md', find: `The matter of ${SECRET}`, replace: `The case of ${SECRET}` });
    const added = await append({ file: 'hr/case.md', section: 'Facts', content: `More ${SECRET}.` });
    expect(ok.isError).toBeUndefined();
    expect(swapped.isError).toBeUndefined();
    expect(added.isError).toBeUndefined();
    expect(miss.isError).toBe(true);
    expect(JSON.stringify(miss)).toContain(SECRET); // the caller still gets the whole message
    expect(log()).not.toContain(SECRET);
    expect(log()).toContain('"operation":"Insert text"');
    expect(log()).toContain('"target":"Facts"'); // a section heading the caller named stays
    expect(log()).toContain('Anchor not found');
  });

  it('is readable by its owner only, and so is the database', () => {
    getLogger().error('a:line');
    for (const f of ['combined.log', 'error.log', 'index.db']) {
      expect((statSync(join(logs, f)).mode & 0o077).toString(8), f).toBe('0');
    }
  });

  it('closes an existing database to every other account', () => {
    const path = join(logs, 'old.db');
    openDatabase(path).close();
    chmodSync(path, 0o644);
    openDatabase(path).close();
    expect((statSync(path).mode & 0o777).toString(8)).toBe('600');
  });
});
