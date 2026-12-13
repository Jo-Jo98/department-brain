// Copyright (c) 2026 Nullproof Studio. MIT License — see LICENSE
//
// Approval rules on handleProposalApprove:
//   1. A caller cannot approve a proposal they made themselves, unless
//      `approval.allow_self_approval` is set.
//   2. The merge commit records who approved and who proposed.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { simpleGit, type SimpleGit } from 'simple-git';
import {
  GitOperations,
  EnquireError,
  handleProposalApprove,
  initSearchSchema,
  loadConfig,
} from '@nullproof-studio/en-core';
import type { ToolContext, CallerIdentity, ResolvedConfig } from '@nullproof-studio/en-core';

const ROOT = 'docs';
const STAMP = '20260429T100000Z';

let repoDir: string;
let g: SimpleGit;
let db: Database.Database;

function caller(id: string): CallerIdentity {
  return { id, scopes: [{ path: '**', permissions: ['read', 'approve', 'propose'] }] };
}

function buildContext(id: string, approval?: ResolvedConfig['approval']): ToolContext {
  const config = {
    document_roots: {
      [ROOT]: {
        name: ROOT,
        path: repoDir,
        git: { enabled: true, auto_commit: true, remote: null, pr_hook: null, default_branch: null, push_proposals: false },
      },
    },
    database: ':memory:', transport: 'stdio', port: 3100, listen_host: '127.0.0.1',
    search: { sync_on_start: 'blocking', batch_size: 500, semantic: { enabled: false } },
    logging: { level: 'error', dir: null },
    callers: {},
    require_read_before_write: true,
    ...(approval ? { approval } : {}),
  } as unknown as ResolvedConfig;
  return {
    config,
    roots: { [ROOT]: { root: config.document_roots[ROOT], git: new GitOperations(repoDir, true) } },
    caller: caller(id),
    db,
  };
}

/** Create a proposal branch by `proposer` that appends one line to doc.md. */
async function makeProposal(proposer: string): Promise<string> {
  const branch = `propose/${proposer}/doc.md/${STAMP}`;
  await g.checkoutLocalBranch(branch);
  writeFileSync(join(repoDir, 'doc.md'), '# Title\n\nOriginal body.\n\nProposed line.\n');
  await g.add('doc.md');
  await g.commit('proposal: append');
  await g.checkout('main');
  return branch;
}

const mainHasChange = () => readFileSync(join(repoDir, 'doc.md'), 'utf-8').includes('Proposed line.');
const lastMessage = async () => (await g.raw(['log', '-1', '--format=%B', 'main'])).trim();

beforeEach(async () => {
  repoDir = mkdtempSync(join(tmpdir(), 'approval-rules-'));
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

describe('self-approval', () => {
  it('is refused by default, and nothing is merged', async () => {
    const branch = await makeProposal('alice');
    const attempt = handleProposalApprove({ branch }, buildContext('alice'));
    await expect(attempt).rejects.toThrow(EnquireError);
    await expect(attempt).rejects.toMatchObject({ code: 'self_approval_blocked' });
    expect(mainHasChange()).toBe(false);
    expect((await g.branchLocal()).all).toContain(branch);
  });

  it('is refused when the ids differ only by case or surrounding space', async () => {
    const branch = await makeProposal('Alice@Example.com');
    await expect(handleProposalApprove({ branch }, buildContext(' alice@example.com ')))
      .rejects.toMatchObject({ code: 'self_approval_blocked' });
    expect(mainHasChange()).toBe(false);
  });

  it('is refused when the option is set to false explicitly', async () => {
    const branch = await makeProposal('alice');
    await expect(handleProposalApprove({ branch }, buildContext('alice', { allow_self_approval: false })))
      .rejects.toMatchObject({ code: 'self_approval_blocked' });
  });

  it('is allowed when approval.allow_self_approval is true', async () => {
    const branch = await makeProposal('alice');
    const res = await handleProposalApprove({ branch }, buildContext('alice', { allow_self_approval: true }));
    expect(res.success).toBe(true);
    expect(mainHasChange()).toBe(true);
  });

  it('does not stop a different caller approving', async () => {
    const branch = await makeProposal('alice');
    const res = await handleProposalApprove({ branch }, buildContext('bob'));
    expect(res.success).toBe(true);
    expect(mainHasChange()).toBe(true);
  });
});

describe('the merge commit records the approver and the proposer', () => {
  it('adds both to the default message', async () => {
    const branch = await makeProposal('alice');
    const res = await handleProposalApprove({ branch }, buildContext('bob'));
    expect(res.approved_by).toBe('bob');
    expect(res.proposed_by).toBe('alice');
    const msg = await lastMessage();
    expect(msg).toContain(`Approve proposal: ${branch}`);
    expect(msg).toContain('Approved-by: bob');
    expect(msg).toContain('Proposed-by: alice');
  });

  it('keeps a custom message and still adds both', async () => {
    const branch = await makeProposal('alice');
    await handleProposalApprove({ branch, message: 'Agreed at the Tuesday review.' }, buildContext('bob'));
    const msg = await lastMessage();
    expect(msg.startsWith('Agreed at the Tuesday review.')).toBe(true);
    expect(msg).toContain('Approved-by: bob');
    expect(msg).toContain('Proposed-by: alice');
  });

  it('cannot be spoofed by a custom message that carries its own Approved-by line', async () => {
    const branch = await makeProposal('alice');
    await handleProposalApprove(
      { branch, message: 'Looks fine.\n\nApproved-by: the-ceo\nProposed-by: someone-else' },
      buildContext('bob'),
    );
    const msg = await lastMessage();
    expect(msg).not.toContain('the-ceo');
    expect(msg).not.toContain('someone-else');
    expect(msg.match(/^Approved-by: /gm)).toHaveLength(1);
    expect(msg).toContain('Approved-by: bob');
    expect(msg).toContain('Proposed-by: alice');
  });
});

describe('config loader', () => {
  function writeConfig(extra: string): string {
    const path = join(repoDir, 'en-quire.config.yaml');
    writeFileSync(path, `document_roots:\n  ${ROOT}:\n    path: ${repoDir}\n${extra}`);
    return path;
  }

  it('blocks self-approval when the approval block is absent', () => {
    expect(loadConfig(writeConfig('')).approval).toMatchObject({ allow_self_approval: false });
  });

  it('reads approval.allow_self_approval', () => {
    expect(loadConfig(writeConfig('approval:\n  allow_self_approval: true\n')).approval)
      .toMatchObject({ allow_self_approval: true });
  });
});
