// Copyright (c) 2026 Nullproof Studio. MIT License — see LICENSE
import { z } from 'zod';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import type { ToolContext } from '@nullproof-studio/en-core';
import { safePath, writeDocument } from '@nullproof-studio/en-core';
import { computeEtag } from '@nullproof-studio/en-core';
import { parserRegistry } from '@nullproof-studio/en-core';
import { indexDocument, assignAnchors } from '@nullproof-studio/en-core';
import { buildCommitMessage, buildProposalBranch } from '@nullproof-studio/en-core';
import { runPostProposeHooks, getLogger } from '@nullproof-studio/en-core';
import { requirePermission, resolveWriteMode } from '@nullproof-studio/en-core';
import { GitRequiredError, ValidationError } from '@nullproof-studio/en-core';
import { resolveFilePath } from '@nullproof-studio/en-core';

export const DocCreateSchema = z.object({
  file: z.string().describe('Document path (e.g. "root/path/to/file.md"). Must not already exist. Existing files are edited in place: doc_find_replace or doc_replace_section for content, doc_move_section to reorder sections, doc_insert_section / doc_delete_section to add or remove them, doc_rename to move the file to a different path.'),
  content: z.string().describe('Full document content including headings. For markdown, start with a top-level heading (e.g. "# Title"). Structure is validated before writing.'),
  mode: z.enum(['write', 'propose']).optional().describe('Write mode: "write" applies immediately, "propose" creates a git branch for review.'),
  message: z.string().optional().describe('Commit message describing the change.'),
});

export async function handleDocCreate(
  args: z.infer<typeof DocCreateSchema>,
  ctx: ToolContext,
) {
  requirePermission(ctx.caller, 'read', args.file);

  const resolved = resolveFilePath(ctx.config.document_roots, args.file);
  const rootCtx = ctx.roots[resolved.rootName];
  const git = rootCtx?.git;
  const mode = resolveWriteMode(ctx.caller, args.file, args.mode);

  if (mode === 'propose' && !git?.available) {
    throw new GitRequiredError('Proposal workflows');
  }

  const absolutePath = safePath(resolved.root.path, resolved.relativePath);
  if (existsSync(absolutePath)) {
    throw new ValidationError(
      `File already exists: ${args.file}. This is not a dead end — existing files are edited in place, and every kind of change has a tool:\n`
      + '- Change a section\'s text: doc_find_replace (targeted) or doc_replace_section (whole body).\n'
      + '- Rename a heading: doc_replace_section with replace_heading=true.\n'
      + '- Reorder or re-nest sections: doc_move_section — atomic cut-and-paste, heading levels and children adjust automatically.\n'
      + '- Add or remove sections: doc_insert_section / doc_append_section / doc_delete_section.\n'
      + '- Put this content at a different path: doc_rename (moves the file within its root), then edit.\n'
      + 'Start with doc_outline to see the current structure. Do not archive-and-recreate the document to restructure it.',
    );
  }

  // Ensure directory exists
  const dir = dirname(absolutePath);
  mkdirSync(dir, { recursive: true });

  let branch: string | undefined;
  const originalBranch = git?.available ? await git.getCurrentBranch() : undefined;

  try {
    if (mode === 'propose' && git?.available) {
      branch = buildProposalBranch(ctx.caller.id, resolved.relativePath);
      await git.createBranch(branch);
    }

    // Validate content before writing
    const parser = parserRegistry.getParser(resolved.relativePath);

    // Auto-assign stable `^id` anchors to headings (markdown only — gated on
    // the strategy so YAML `#` comment lines are never mistaken for headings).
    const supportsAnchors = parser.ops.deriveAnchorId !== undefined && parser.ops.formatAnchor !== undefined;
    const content = supportsAnchors ? assignAnchors(args.content).content : args.content;

    const createWarnings = parser.validate(content);
    const hasErrors = createWarnings.some((w) =>
      w.includes('syntax error') || w.includes('parse error') || w.includes('Duplicate sibling'));
    if (hasErrors) {
      throw new ValidationError(
        `Write blocked — content has structural issues:\n${createWarnings.join('\n')}`,
      );
    }

    writeDocument(resolved.root.path, resolved.relativePath, content);

    let commit: string | undefined;
    if (git?.available) {
      const commitMsg = buildCommitMessage({
        operation: 'Create document',
        target: args.file,
        file: args.file,
        caller: ctx.caller.id,
        mode,
        userMessage: args.message,
      });
      commit = await git.commitFile(resolved.relativePath, commitMsg);

      if (mode === 'propose' && branch) {
        createWarnings.push(...await runPostProposeHooks(
          git,
          { branch, file: args.file, caller: ctx.caller.id },
          getLogger(),
        ));
      }
    }

    // Index the new document (use prefixed path). Extract links so the
    // create path doesn't ship with empty doc_links rows for a file that
    // does have references in its body — same fix as write-helpers.
    try {
      const tree = parser.parse(content);
      const links = parser.extractLinks?.(content) ?? [];
      indexDocument(ctx.db, resolved.prefixedPath, tree, content, undefined, links);
    } catch {
      // Non-fatal
    }

    return {
      success: true, file: args.file, mode, branch, commit, etag: computeEtag(content),
      ...(createWarnings.length > 0 && { warnings: createWarnings }),
    };
  } finally {
    if (mode === 'propose' && originalBranch && git?.available) {
      await git.switchBranch(originalBranch);
    }
  }
}
