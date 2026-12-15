// Copyright (c) 2026 Nullproof Studio. MIT License — see LICENSE
//
// End-to-end proposal round trip through the real write tools.
//
// The proposal branch must carry the ROOT-RELATIVE path, because
// parseProposalBranch() prefixes the root name when it turns the branch
// back into a file path. If a write tool builds the branch from the
// root-prefixed path instead, the round trip yields `docs/docs/...`, and
// every permission check on the proposal (list, diff, approve, reject)
// is made against a path that no folder-scoped grant can match.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { simpleGit } from 'simple-git';
import '../../../src/parsers/markdown-parser.js';
import '../../../src/parsers/yaml-parser.js';
import '../../../src/parsers/jsonl-parser.js';
import type { ToolContext, ResolvedConfig, CallerIdentity, RootContext } from '@nullproof-studio/en-core';
import {
  initSearchSchema,
  GitOperations,
  PermissionDeniedError,
  handleProposalsList,
  handleProposalDiff,
  handleProposalApprove,
  handleProposalReject,
} from '@nullproof-studio/en-core';
import { handleDocAppendSection } from '../../../src/tools/write/doc-append-section.js';
import { handleDocCreate } from '../../../src/tools/write/doc-create.js';
import { handleDocRename } from '../../../src/tools/write/doc-rename.js';

const STAMP = String.raw`\d{8}T\d{6}Z`;

const rep: CallerIdentity = {
  id: 'rep',
  scopes: [{ path: 'docs/sops/**', permissions: ['read', 'search', 'propose'] }],
};
const sopsOwner: CallerIdentity = {
  id: 'sops-owner',
  scopes: [{ path: 'docs/sops/**', permissions: ['read', 'approve'] }],
};
const hrOwner: CallerIdentity = {
  id: 'hr-owner',
  scopes: [{ path: 'docs/hr/**', permissions: ['read', 'approve'] }],
};

let dir: string;
let db: Database.Database;
let ctx: ToolContext;

const as = (caller: CallerIdentity): ToolContext => ({ ...ctx, caller });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'enquire-scoped-approver-'));
  mkdirSync(join(dir, 'sops'));
  mkdirSync(join(dir, 'hr'));
  writeFileSync(join(dir, 'sops', 'deploy.md'), '# Deploy\n\n## Steps\n\nRun the script.\n');
  writeFileSync(join(dir, 'hr', 'pay.md'), '# Pay\n\n## Bands\n\nPrivate.\n');

  const g = simpleGit(dir);
  await g.init();
  await g.addConfig('user.email', 'test@example.com');
  await g.addConfig('user.name', 'Test');
  await g.addConfig('commit.gpgsign', 'false');
  await g.raw(['symbolic-ref', 'HEAD', 'refs/heads/main']);
  await g.add('.');
  await g.commit('init');

  db = new Database(':memory:');
  initSearchSchema(db);
  const config = {
    document_roots: {
      docs: {
        name: 'docs',
        path: dir,
        git: { enabled: true, auto_commit: true, remote: null, pr_hook: null, default_branch: null, push_proposals: false },
      },
    },
    database: ':memory:', transport: 'stdio', port: 0,
    search: { sync_on_start: 'blocking', batch_size: 100, semantic: { enabled: false } },
    logging: { level: 'error', dir: null }, callers: {}, require_read_before_write: false,
  } as unknown as ResolvedConfig;
  const roots: Record<string, RootContext> = {
    docs: { root: config.document_roots.docs, git: new GitOperations(dir, true) },
  };
  ctx = { config, roots, caller: rep, db };
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function proposeAppend(): Promise<string> {
  const res = await handleDocAppendSection(
    { file: 'docs/sops/deploy.md', section: 'Steps', content: 'Then check the logs.', mode: 'propose' },
    as(rep),
  ) as { success: boolean; branch?: string };
  expect(res.success).toBe(true);
  expect(res.branch).toBeDefined();
  return res.branch!;
}

describe('proposal branches carry the root-relative path', () => {
  it('doc_append_section (shared write path)', async () => {
    const branch = await proposeAppend();
    expect(branch).toMatch(new RegExp(String.raw`^propose/rep/sops/deploy\.md/${STAMP}$`));
  });

  it('doc_create', async () => {
    const res = await handleDocCreate(
      { file: 'docs/sops/rollback.md', content: '# Rollback\n\nUndo the deploy.\n', mode: 'propose' },
      as(rep),
    ) as { branch?: string };
    expect(res.branch).toMatch(new RegExp(String.raw`^propose/rep/sops/rollback\.md/${STAMP}$`));
  });

  it('doc_rename', async () => {
    const res = await handleDocRename(
      { source: 'docs/sops/deploy.md', destination: 'docs/sops/release.md', mode: 'propose' },
      as(rep),
    ) as { branch?: string };
    expect(res.branch).toMatch(new RegExp(String.raw`^propose/rep/sops/deploy\.md/${STAMP}$`));
  });
});

describe('a decision made through a tool leaves the same record as one made on the page', () => {
  const rows = () => db.prepare('SELECT branch, file, proposer, decided_by, decision, note, commit_id FROM review_decisions ORDER BY id').all();

  it('records a rejection with its reason and the commit that was kept', async () => {
    const branch = await proposeAppend();
    const tip = (await simpleGit(dir).revparse([branch])).trim();
    await handleProposalReject({ branch, reason: 'not now' }, as(sopsOwner));
    expect(rows()).toEqual([{
      branch, file: 'docs/sops/deploy.md', proposer: 'rep', decided_by: 'sops-owner', decision: 'rejected', note: 'not now', commit_id: tip,
    }]);
  });

  it('records an approval with the merge commit', async () => {
    const branch = await proposeAppend();
    const { merge_commit } = await handleProposalApprove({ branch }, as(sopsOwner));
    expect(rows()).toMatchObject([{ branch, decision: 'approved', note: null, commit_id: merge_commit }]);
  });

  it('records an approval that is live even when the branch cannot be removed afterwards', async () => {
    const branch = await proposeAppend();
    const git = ctx.roots.docs.git;
    git.deleteBranch = async () => { throw new Error('cannot lock ref'); };
    await expect(handleProposalApprove({ branch }, as(sopsOwner))).resolves.toMatchObject({ success: true });
    expect(readFileSync(join(dir, 'sops', 'deploy.md'), 'utf8')).toContain('Then check the logs.');
    expect(rows()).toMatchObject([{ branch, decision: 'approved' }]);
  });

  it('does not report a finished decision as failed when the database cannot be written', async () => {
    const branch = await proposeAppend();
    const readOnly = { exec: () => { throw new Error('readonly'); }, prepare: () => { throw new Error('readonly'); } };
    await expect(handleProposalReject({ branch }, { ...as(sopsOwner), db: readOnly as never })).resolves.toMatchObject({ success: true });
  });
});

describe('a folder-scoped approver can act on proposals in that folder', () => {
  it('lists the proposal under its real path', async () => {
    await proposeAppend();
    const { proposals } = await handleProposalsList({ scope: 'docs/sops/**' }, as(sopsOwner));
    expect(proposals.map((p) => p.file)).toEqual(['docs/sops/deploy.md']);
    expect(proposals[0].caller).toBe('rep');
  });

  it('shows the proposer their own proposal', async () => {
    await proposeAppend();
    const { proposals } = await handleProposalsList({ scope: 'docs/sops/**' }, as(rep));
    expect(proposals.map((p) => p.file)).toEqual(['docs/sops/deploy.md']);
  });

  it('returns the diff', async () => {
    const branch = await proposeAppend();
    const res = await handleProposalDiff({ branch }, as(sopsOwner));
    expect(res.file).toBe('docs/sops/deploy.md');
    expect(res.diff).toContain('Then check the logs.');
  });

  it('approves it, and the change lands on the default branch', async () => {
    const branch = await proposeAppend();
    const res = await handleProposalApprove({ branch }, as(sopsOwner));
    expect(res.success).toBe(true);
    expect(res.file).toBe('docs/sops/deploy.md');
    expect(readFileSync(join(dir, 'sops', 'deploy.md'), 'utf-8')).toContain('Then check the logs.');
  });

  it('rejects it', async () => {
    const branch = await proposeAppend();
    const res = await handleProposalReject({ branch }, as(sopsOwner));
    expect(res.success).toBe(true);
  });
});

describe('an approver scoped to a different folder is still refused', () => {
  it('cannot see, read, approve or reject the proposal', async () => {
    const branch = await proposeAppend();
    await expect(handleProposalsList({ scope: 'docs/sops/**' }, as(hrOwner))).rejects.toThrow(PermissionDeniedError);
    const own = await handleProposalsList({ scope: 'docs/hr/**' }, as(hrOwner));
    expect(own.proposals).toEqual([]);
    await expect(handleProposalDiff({ branch }, as(hrOwner))).rejects.toThrow(PermissionDeniedError);
    await expect(handleProposalApprove({ branch }, as(hrOwner))).rejects.toThrow(PermissionDeniedError);
    await expect(handleProposalReject({ branch }, as(hrOwner))).rejects.toThrow(PermissionDeniedError);
  });
});
