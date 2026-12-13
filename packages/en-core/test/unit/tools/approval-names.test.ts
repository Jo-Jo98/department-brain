// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
//
// People are identified by an id that never changes. History and the review
// page show a name beside it. These tests cover where names come from, and
// that a name never decides anything.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { simpleGit, type SimpleGit } from 'simple-git';
import {
  GitOperations,
  handleProposalApprove,
  initSearchSchema,
  rememberCallerName,
  callerNameOf,
  describeCaller,
} from '@nullproof-studio/en-core';
import type { ToolContext, CallerIdentity, ResolvedConfig } from '@nullproof-studio/en-core';

const ALEX = '11111111-0000-4000-8000-111111111111';
const SAM = '22222222-0000-4000-8000-222222222222';

let repoDir: string;
let g: SimpleGit;
let db: Database.Database;

function context(caller: CallerIdentity): ToolContext {
  const config = {
    document_roots: {
      docs: { name: 'docs', path: repoDir, git: { enabled: true, auto_commit: true, remote: null, pr_hook: null, default_branch: null, push_proposals: false } },
    },
    database: ':memory:', transport: 'stdio', port: 3100, listen_host: '127.0.0.1',
    search: { sync_on_start: 'blocking', batch_size: 500, semantic: { enabled: false } },
    logging: { level: 'error', dir: null },
    callers: {},
    require_read_before_write: true,
  } as unknown as ResolvedConfig;
  return { config, roots: { docs: { root: config.document_roots.docs, git: new GitOperations(repoDir, true) } }, caller, db };
}

const person = (id: string, name?: string): CallerIdentity =>
  ({ id, scopes: [{ path: '**', permissions: ['read', 'approve', 'propose'] }], ...(name ? { name } : {}) });

async function proposalBy(proposer: string): Promise<string> {
  const branch = `propose/${proposer}/doc.md/20260429T100000Z`;
  await g.checkoutLocalBranch(branch);
  writeFileSync(join(repoDir, 'doc.md'), '# Title\n\nOriginal body.\n\nProposed line.\n');
  await g.add('doc.md');
  await g.commit('proposal: append');
  await g.checkout('main');
  return branch;
}

const record = async (): Promise<string[]> =>
  (await g.raw(['log', '-1', '--format=%B', 'main'])).split('\n').filter((l) => /^(Approved|Proposed)-by:/.test(l));

beforeEach(async () => {
  repoDir = mkdtempSync(join(tmpdir(), 'approval-names-'));
  db = new Database(':memory:');
  initSearchSchema(db);
  g = simpleGit(repoDir);
  await g.init();
  await g.addConfig('user.email', 'test@example.com');
  await g.addConfig('user.name', 'Test');
  await g.addConfig('commit.gpgsign', 'false');
  await g.raw(['symbolic-ref', 'HEAD', 'refs/heads/main']);
  writeFileSync(join(repoDir, 'doc.md'), '# Title\n\nOriginal body.\n');
  await g.add('doc.md');
  await g.commit('init');
});

afterEach(() => {
  db.close();
  rmSync(repoDir, { recursive: true, force: true });
});

describe('remembering names', () => {
  it('stores the name from a sign-in and gives it back by id, whatever the capitals', () => {
    rememberCallerName(db, { id: ALEX, name: 'alex@example.com' });
    expect(callerNameOf(db, ALEX)).toBe('alex@example.com');
    expect(callerNameOf(db, ` ${ALEX.toUpperCase()} `)).toBe('alex@example.com');
  });

  it('keeps the latest name when a person is renamed', () => {
    rememberCallerName(db, { id: ALEX, name: 'alex@example.com' });
    rememberCallerName(db, { id: ALEX, name: 'alex.renamed@example.com' });
    expect(callerNameOf(db, ALEX)).toBe('alex.renamed@example.com');
  });

  it('knows nothing about a caller who never signed in with a name', () => {
    rememberCallerName(db, { id: SAM });
    expect(callerNameOf(db, SAM)).toBeUndefined();
    expect(callerNameOf(db, 'never-seen')).toBeUndefined();
  });

  it('does not fail when there is no database', () => {
    expect(() => rememberCallerName(undefined, { id: ALEX, name: 'x' })).not.toThrow();
    expect(callerNameOf(undefined, ALEX)).toBeUndefined();
  });

  it('writes the id first and the name in brackets, and the id alone when there is no name', () => {
    expect(describeCaller(ALEX, 'alex@example.com')).toBe(`${ALEX} (alex@example.com)`);
    expect(describeCaller('manager')).toBe('manager');
    expect(describeCaller('manager', 'Manager')).toBe('manager');
  });
});

describe('the record of an approval', () => {
  it('names both people by id, with the name beside it', async () => {
    rememberCallerName(db, { id: ALEX, name: 'alex@example.com' });
    const branch = await proposalBy(ALEX);
    await handleProposalApprove({ branch }, context(person(SAM, 'sam@example.com')));
    expect(await record()).toEqual([
      `Approved-by: ${SAM} (sam@example.com)`,
      `Proposed-by: ${ALEX} (alex@example.com)`,
    ]);
  });

  it('gives the id alone for a caller with no name, as with fixed keys', async () => {
    const branch = await proposalBy('rep');
    await handleProposalApprove({ branch }, context(person('manager')));
    expect(await record()).toEqual(['Approved-by: manager', 'Proposed-by: rep']);
  });

  it('still refuses a person approving their own change when their name has changed', async () => {
    rememberCallerName(db, { id: ALEX, name: 'alex@example.com' });
    const branch = await proposalBy(ALEX);
    await expect(handleProposalApprove({ branch }, context(person(ALEX, 'someone.else@example.com'))))
      .rejects.toMatchObject({ code: 'self_approval_blocked' });
  });

  it('lets a different person approve even when they carry the same name', async () => {
    rememberCallerName(db, { id: ALEX, name: 'alex@example.com' });
    const branch = await proposalBy(ALEX);
    const result = await handleProposalApprove({ branch }, context(person(SAM, 'alex@example.com')));
    expect(result.success).toBe(true);
    expect((await record())[0]).toBe(`Approved-by: ${SAM} (alex@example.com)`);
  });

  it('removes a forged record from the approver\'s own message', async () => {
    const branch = await proposalBy(ALEX);
    await handleProposalApprove(
      { branch, message: 'Looks fine\n\nApproved-by: the-boss\nProposed-by: nobody' },
      context(person(SAM, 'sam@example.com')),
    );
    expect(await record()).toEqual([`Approved-by: ${SAM} (sam@example.com)`, `Proposed-by: ${ALEX}`]);
  });
});
