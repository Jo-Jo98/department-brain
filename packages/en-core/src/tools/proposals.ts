// Copyright (c) 2026 Nullproof Studio. MIT License — see LICENSE
import { z } from 'zod';
import type { ToolContext } from './context.js';
import { recordDecision } from './decisions.js';
import { requirePermission, filterPermitted } from '../rbac/permissions.js';
import { EnquireError, GitRequiredError, MergeConflictError, ValidationError } from '../shared/errors.js';
import { getProductName } from '../shared/logger.js';
import { parseProposalBranch, parseCommitMessage } from '../git/commit-message.js';
import type { GitOperations } from '../git/operations.js';
import { getLogger } from '../shared/logger.js';
import { callerNameOf, describeCaller } from '../shared/caller-names.js';

/**
 * Format-agnostic proposal governance handlers.
 *
 * Shared by en-quire (registered as doc_proposals_*) and en-scribe
 * (registered as text_proposals_*). Branch names encode paths with
 * literal `/` separators so the branch → file round-trip is lossless
 * regardless of the binary that created the proposal.
 */

function findGitRoot(ctx: ToolContext, rootName?: string): { name: string; git: GitOperations } {
  if (rootName) {
    const rootCtx = ctx.roots[rootName];
    if (!rootCtx?.git?.available) {
      throw new GitRequiredError(`Proposals (root "${rootName}" has no git)`);
    }
    return { name: rootName, git: rootCtx.git };
  }

  for (const [name, rootCtx] of Object.entries(ctx.roots)) {
    if (rootCtx.git?.available) {
      return { name, git: rootCtx.git };
    }
  }

  throw new GitRequiredError('Proposals (no git-enabled roots)');
}

async function collectProposals(ctx: ToolContext) {
  const allProposals: Array<{
    branch: string;
    caller: string;
    file: string;
    root: string;
    section: string;
    operation: string;
    message: string;
    created: string;
    diff_summary: string;
  }> = [];

  const log = getLogger();

  for (const [name, rootCtx] of Object.entries(ctx.roots)) {
    if (!rootCtx.git?.available) continue;

    const branches = await rootCtx.git.listBranches('propose/');
    for (const branch of branches) {
      const { caller, file, timestamp } = parseProposalBranch(branch, name);

      let section = '';
      let operation = '';
      let message = '';
      let created = timestamp;
      let diff_summary = '';

      try {
        const tip = await rootCtx.git.getProposalTipCommit(branch);
        created = tip.authorDate;
        diff_summary = tip.diffSummary;

        const meta = parseCommitMessage(tip.message);
        if (meta) {
          section = meta.target;
          operation = meta.operation;
          message = meta.userMessage ?? '';
        }
      } catch (err) {
        // Branch exists but tip inspection failed (e.g. shallow clone,
        // missing ref). Fall back to branch-name-derived fields.
        log.warn('proposals:tip-inspection-failed', { branch, error: String(err) });
      }

      allProposals.push({
        branch,
        caller,
        file,
        root: name,
        section,
        operation,
        message,
        created,
        diff_summary,
      });
    }
  }

  return allProposals;
}

// --- proposals_list ---

export const ProposalsListSchema = z.object({
  scope: z.string().optional(),
  caller: z.string().optional(),
});

export async function handleProposalsList(
  args: z.infer<typeof ProposalsListSchema>,
  ctx: ToolContext,
) {
  requirePermission(ctx.caller, 'read', args.scope ?? '**');

  const proposals = await collectProposals(ctx);

  // Every proposal is checked, not just the scope argument (see filterPermitted).
  const filtered = filterPermitted(ctx.caller, 'read', proposals, (p) => p.file)
    .filter((p) => (args.caller ? p.caller === args.caller : true))
    .filter((p) => (args.scope ? p.file.startsWith(args.scope.replace(/\*+/g, '')) : true));

  return { proposals: filtered };
}

// --- proposal_diff ---

export const ProposalDiffSchema = z.object({
  branch: z.string(),
  root: z.string().optional().describe('Root name where the proposal lives. Required if multiple git-enabled roots.'),
});

export async function handleProposalDiff(
  args: z.infer<typeof ProposalDiffSchema>,
  ctx: ToolContext,
) {
  const { name: root, git } = findGitRoot(ctx, args.root);

  const { caller, file } = parseProposalBranch(args.branch, root);

  requirePermission(ctx.caller, 'read', file);

  const diff = await git.getDiff(args.branch);

  let message = '';
  try {
    const tip = await git.getProposalTipCommit(args.branch);
    message = parseCommitMessage(tip.message)?.userMessage ?? '';
  } catch {
    // Leave message empty if tip inspection fails.
  }

  // Surface merge state on the diff response so reviewers see drift before
  // they approve. `checkMergeable` uses `git merge-tree --write-tree` so it
  // doesn't touch the working tree — safe to call on every diff request.
  let can_merge = true;
  let conflicts: string[] = [];
  try {
    const merge = await git.checkMergeable(args.branch);
    can_merge = merge.can_merge;
    conflicts = merge.conflicts;
  } catch (err) {
    // Non-fatal: treat unknown mergeability as "unknown" rather than blocking
    // diff inspection. The approve path re-checks and fails closed there.
    getLogger().warn('checkMergeable failed during proposal_diff', {
      branch: args.branch,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return { diff, file, caller, message, can_merge, conflicts };
}

// --- proposal_approve ---

export const ProposalApproveSchema = z.object({
  branch: z.string(),
  message: z.string().optional(),
  root: z.string().optional(),
});

/** Caller ids are compared without regard to case or surrounding space. */
function sameIdentity(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

const oneLine = (s: string): string => s.replace(/[\r\n]+/g, ' ').trim();

/**
 * Build the merge commit message for an approval: the caller's message (or
 * the default), then `Approved-by` and `Proposed-by` lines.
 *
 * The message is supplied by the approving caller, which is often an agent,
 * so any `Approved-by:` / `Proposed-by:` lines already in it are removed
 * first. The only such lines in history are the ones written here from the
 * verified caller id and the proposal branch.
 *
 * Each line gives the id first, because the id is what identifies the person
 * and never changes. A name follows in brackets when one is known, so a
 * reader does not have to look the id up. The names come from verified
 * sign-ins (see caller-names.ts), never from the message.
 */
function approvalMessage(base: string, approver: string, proposer: string): string {
  const body = base
    .replace(/^[ \t]*(approved-by|proposed-by)[ \t]*:.*$/gim, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return `${body}\n\nApproved-by: ${oneLine(approver)}\nProposed-by: ${oneLine(proposer)}`;
}

export async function handleProposalApprove(
  args: z.infer<typeof ProposalApproveSchema>,
  ctx: ToolContext,
  /** What to keep as the approver's note. Left out, it is the message. */
  note: string | null = args.message ?? null,
) {
  // Resolve the root + target file BEFORE the permission check so the
  // check can be scoped to the specific file, not a global '**'. A caller
  // with approve on skills/** must not be able to approve a proposal
  // targeting sops/** just because they have 'approve' somewhere.
  const { name: root, git } = findGitRoot(ctx, args.root);
  const { caller: proposer, file } = parseProposalBranch(args.branch, root);

  requirePermission(ctx.caller, 'approve', file);

  // A proposal needs a second person. Checked after the permission check so
  // a caller without `approve` learns nothing about who proposed what.
  const allowSelfApproval = ctx.config.approval?.allow_self_approval ?? false;
  if (!allowSelfApproval && sameIdentity(ctx.caller.id, proposer)) {
    throw new EnquireError(
      'self_approval_blocked',
      'You cannot approve your own proposal. Ask another approver to review it.',
    );
  }

  // Pre-flight: refuse to approve a proposal that can't be merged cleanly.
  // approveProposal() already verifies remote state; this adds the structural
  // check (the proposal hasn't drifted relative to the default branch's tree)
  // so we fail before mutating any local state.
  const { can_merge, conflicts } = await git.checkMergeable(args.branch);
  if (!can_merge) {
    throw new MergeConflictError(args.branch, conflicts);
  }

  const mergeMessage = approvalMessage(
    args.message ?? `[${getProductName()}] Approve proposal: ${args.branch}`,
    describeCaller(ctx.caller.id, ctx.caller.name),
    describeCaller(proposer, callerNameOf(ctx.db, proposer)),
  );
  const { merge_commit } = await git.approveProposal(args.branch, mergeMessage, (commit) => recordDecision(ctx.db, {
    root, branch: args.branch, file, proposer, decided_by: ctx.caller.id, decision: 'approved', note, commit,
  }));

  return {
    success: true,
    merge_commit,
    file,
    branch: args.branch,
    approved_by: oneLine(ctx.caller.id),
    proposed_by: proposer,
  };
}

// --- proposal_reject ---

export const ProposalRejectSchema = z.object({
  branch: z.string(),
  reason: z.string().optional(),
  root: z.string().optional(),
});

export async function handleProposalReject(
  args: z.infer<typeof ProposalRejectSchema>,
  ctx: ToolContext,
) {
  // Branch validation must happen BEFORE any git state is touched —
  // otherwise a caller with global 'approve' could pass any local branch
  // name (e.g. 'main', 'feature/whatever') and delete it. The prefix check
  // plus the structural check below keep this function to `propose/*`
  // branches only.
  if (!args.branch.startsWith('propose/')) {
    throw new ValidationError(
      `Can only reject proposal branches (propose/...). Got: ${args.branch}`,
    );
  }
  // Minimum structure: propose/{caller}/{...file}/{timestamp}
  if (args.branch.split('/').length < 4) {
    throw new ValidationError(
      `Malformed proposal branch: ${args.branch}`,
    );
  }

  const { name: root, git } = findGitRoot(ctx, args.root);
  const { file, caller: proposer } = parseProposalBranch(args.branch, root);

  requirePermission(ctx.caller, 'approve', file);

  const commit = await git.archiveRejected(args.branch);
  recordDecision(ctx.db, {
    root, branch: args.branch, file, proposer, decided_by: ctx.caller.id, decision: 'rejected', note: args.reason ?? null, commit,
  });

  return { success: true, branch: args.branch, kept_commit: commit };
}
