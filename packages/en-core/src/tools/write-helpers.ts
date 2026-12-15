// Copyright (c) 2026 Nullproof Studio. MIT License — see LICENSE
import type { ToolContext } from './context.js';
import type { EncodingInfo } from '../shared/types.js';
import { writeDocument, readDocument } from '../shared/file-utils.js';
import { parserRegistry } from '../document/parser-registry.js';
import type { DocumentParser } from '../document/parser-registry.js';
import { indexDocument } from '../search/indexer.js';
import { removeEmbeddingsForFile } from '../search/vector-store.js';
import { buildCommitMessage, buildProposalBranch } from '../git/commit-message.js';
import { runPostProposeHooks } from '../git/post-propose.js';
import { generateDiff } from '../shared/diff.js';
import { resolveWriteMode } from '../rbac/permissions.js';
import { GitRequiredError, ValidationError } from '../shared/errors.js';
import { resolveFilePath } from '../config/roots.js';
import { computeEtag, validateEtag } from '../shared/etag.js';
import { getLogger } from '../shared/logger.js';
import { brokenInboundLinkWarnings } from './link-breakage.js';
export interface WriteOperationParams {
  file: string;
  operation: string;
  target: string;
  /** True when `target` is text taken from the document, such as an anchor. It is then kept out of the log. */
  target_is_text?: boolean;
  mode?: 'write' | 'propose';
  message?: string;
  if_match?: string;
}

export interface WriteOperationResult {
  success: boolean;
  file: string;
  mode: 'write' | 'propose';
  branch?: string;
  commit?: string;
  diff?: string;
  warnings?: string[];
  etag?: string;
}

/**
 * Execute a write operation with git commit and index update.
 *
 * Handles:
 * 1. Mode resolution (write vs propose)
 * 2. Branch management for proposals
 * 3. File writing
 * 4. Git commit
 * 5. Search index update
 * 6. Diff generation
 */
export async function executeWrite(
  ctx: ToolContext,
  params: WriteOperationParams,
  oldContent: string,
  newContent: string,
  encoding: EncodingInfo,
): Promise<WriteOperationResult> {
  const logger = getLogger();
  const start = performance.now();
  logger.info('write:start', {
    operation: params.operation,
    file: params.file,
    ...(params.target_is_text ? {} : { target: params.target }),
  });

  // ETag validation — must happen before any side effects
  const currentEtag = computeEtag(oldContent);
  validateEtag(params.if_match, currentEtag, params.file, ctx.config.require_read_before_write);
  logger.debug('write:etag-validated', { file: params.file });

  const resolved = resolveFilePath(ctx.config.document_roots, params.file);
  const rootCtx = ctx.roots[resolved.rootName];
  const git = rootCtx?.git;
  const mode = resolveWriteMode(ctx.caller, params.file, params.mode);

  if (mode === 'propose' && !git?.available) {
    throw new GitRequiredError('Proposal workflows');
  }

  let branch: string | undefined;
  const originalBranch = git?.available ? await git.getCurrentBranch() : undefined;

  // Validate output before writing
  const parser = parserRegistry.getParser(resolved.relativePath);
  const warnings = parser.validate(newContent);
  const hasErrors = warnings.some((w) =>
    w.includes('syntax error') || w.includes('parse error') || w.includes('Duplicate sibling'));
  if (hasErrors) {
    throw new ValidationError(
      `Write blocked — output has structural issues:\n${warnings.join('\n')}`,
    );
  }
  logger.debug('write:content-validated', { file: params.file, warningCount: warnings.length });

  try {
    // Create proposal branch if needed
    if (mode === 'propose' && git?.available) {
      branch = buildProposalBranch(ctx.caller.id, resolved.relativePath);
      await git.createBranch(branch);
      logger.debug('write:branch-created', { file: params.file, branch });
    }

    // Write the file
    writeDocument(resolved.root.path, resolved.relativePath, newContent, encoding.lineEnding);
    logger.debug('write:file-written', { file: params.file });

    // Git commit
    let commit: string | undefined;
    if (git?.available) {
      const commitMsg = buildCommitMessage({
        operation: params.operation,
        target: params.target,
        file: params.file,
        caller: ctx.caller.id,
        mode,
        userMessage: params.message,
      });
      commit = await git.commitFile(resolved.relativePath, commitMsg);
      logger.debug('write:git-committed', { file: params.file, commit });

      if (mode === 'propose' && branch) {
        warnings.push(...await runPostProposeHooks(
          git,
          { branch, file: params.file, caller: ctx.caller.id },
          logger,
        ));
      }
    }

    // Update search index (use prefixed path for index key).
    // Re-extract links from the new content so doc_links stays in lockstep
    // with the body — without this pass, indexDocument(..., links: undefined)
    // sees the default empty array and storeLinks erases every row for
    // this file, breaking doc_references / doc_referenced_by until the
    // next full sync repopulates.
    try {
      const parser = parserRegistry.getParser(resolved.relativePath);
      const tree = parser.parse(newContent);
      const links = parser.extractLinks?.(newContent) ?? [];
      indexDocument(ctx.db, resolved.prefixedPath, tree, newContent, undefined, links);
      // Drop semantic-index rows for this file. The vec content was
      // embedded against the OLD section bodies, so leaving it in place
      // means semantic and hybrid search return matches against text
      // that no longer exists. Better to lose semantic results until
      // the next syncEmbeddings pass than to return stale content.
      try {
        removeEmbeddingsForFile(ctx.db, resolved.prefixedPath);
      } catch {
        /* sqlite-vec table absent (semantic disabled) — no-op */
      }
      logger.debug('write:index-updated', { file: params.file });
    } catch (indexErr) {
      // Index update failure is non-fatal
      logger.warn('write:index-failed', { file: params.file, error: String(indexErr) });
    }

    // Warn about inbound links this write breaks (#154). Markdown only —
    // links address markdown headings. Best-effort, never fails the write.
    if (/\.mdx?$/i.test(resolved.relativePath)) {
      try {
        warnings.push(...brokenInboundLinkWarnings(
          ctx, resolved.prefixedPath, params.operation, parser.parse(oldContent), parser.parse(newContent),
        ));
      } catch (linkErr) {
        logger.warn('write:link-check-failed', { file: params.file, error: String(linkErr) });
      }
    }

    // Generate diff
    const diff = generateDiff(params.file, oldContent, newContent);

    const durationMs = Math.round(performance.now() - start);
    const newEtag = computeEtag(newContent);
    logger.info('write:complete', { file: params.file, mode, durationMs });
    return {
      success: true, file: params.file, mode, branch, commit, diff, etag: newEtag,
      ...(warnings.length > 0 && { warnings }),
    };
  } finally {
    // Switch back to original branch after proposal
    if (mode === 'propose' && originalBranch && git?.available) {
      await git.switchBranch(originalBranch);
    }
  }
}

/**
 * Load a document's content, section tree, and parser.
 */
export function loadDocument(ctx: ToolContext, file: string) {
  const resolved = resolveFilePath(ctx.config.document_roots, file);
  const { content, encoding } = readDocument(resolved.root.path, resolved.relativePath);
  const parser = parserRegistry.getParser(resolved.relativePath);
  const tree = parser.parse(content);
  const etag = computeEtag(content);
  return { content, encoding, tree, parser, etag };
}
