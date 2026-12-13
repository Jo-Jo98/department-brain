// Copyright (c) 2026 Department Brain contributors. MIT License — see LICENSE
/**
 * Propose a new folder.
 *
 * A folder is only useful to an AI tool once the guide file above it says
 * that it exists and what it is for. So one proposal carries both pieces:
 *   1. the new folder's own guide file, and
 *   2. a line in the parent folder's guide file that points to it.
 * They are approved or rejected together. A folder can never exist without
 * being referenced, or be referenced without existing.
 *
 * Nothing is written to the default branch here. The proposal goes through
 * the same approval as any other change, and the approver has to own both
 * files.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  requirePermission,
  resolveFilePath,
  readDocument,
  writeDocument,
  buildProposalBranch,
  buildCommitMessage,
  runPostProposeHooks,
  GitRequiredError,
  ValidationError,
  getLogger,
} from '@nullproof-studio/en-core';
import type { ToolContext } from '@nullproof-studio/en-core';

export const DEFAULT_GUIDE_FILE = 'START-HERE.md';

export interface NewFolderInput {
  /** Root-prefixed path of the folder to create it in, e.g. `brain/sales`. */
  parent: string;
  /** The folder's name as a person would write it, e.g. `Acme renewal`. */
  name: string;
  /** One sentence on what the folder is for. */
  purpose: string;
}

export interface NewFolderResult {
  branch: string;
  /** Root-prefixed path of the new folder. */
  folder: string;
  /** Root-prefixed paths of the files the proposal touches. */
  files: string[];
}

/** `Acme renewal 2027` → `acme-renewal-2027`. */
export function folderSlug(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Check and tidy what the person typed. Throws ValidationError with a plain message. */
export function checkNewFolder(input: { name: string; purpose: string }): { title: string; slug: string; purpose: string } {
  const title = input.name.replace(/\s+/g, ' ').trim();
  const purpose = input.purpose.replace(/\s+/g, ' ').trim();
  if (title.length < 2 || title.length > 60) {
    throw new ValidationError('Give the folder a name between 2 and 60 characters.');
  }
  // The name goes into a markdown link, so keep it to plain words.
  if (!/^[\p{L}\p{N} &,.'()_-]+$/u.test(title)) {
    throw new ValidationError("Use only letters, numbers, spaces and & , . ' ( ) - _ in the folder name.");
  }
  const slug = folderSlug(title);
  if (slug.length < 2) {
    throw new ValidationError('The folder name needs at least two letters or numbers.');
  }
  if (purpose.length < 10 || purpose.length > 300) {
    throw new ValidationError('Say what the folder is for in one sentence, between 10 and 300 characters.');
  }
  return { title, slug, purpose };
}

/**
 * Add a line for the new folder to a guide file's "Folders" section,
 * creating the section at the end if there is none.
 */
export function addFolderLine(content: string, line: string): string {
  const lines = content.replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n');
  const heading = lines.findIndex((l) => /^##\s+Folders\s*$/i.test(l));
  if (heading === -1) return `${lines.join('\n')}\n\n## Folders\n\n${line}\n`;

  let end = lines.length;
  for (let i = heading + 1; i < lines.length; i++) {
    if (/^#{1,6}\s/.test(lines[i])) { end = i; break; }
  }
  let last = heading;
  for (let i = heading + 1; i < end; i++) {
    if (lines[i].trim() !== '') last = i;
  }
  const insert = last === heading ? ['', line] : [line];
  lines.splice(last + 1, 0, ...insert);
  // Keep a blank line between the list and the heading that follows it.
  const after = last + 1 + insert.length;
  if (after < lines.length && lines[after].trim() !== '') lines.splice(after, 0, '');
  return `${lines.join('\n')}\n`;
}

export async function proposeNewFolder(
  ctx: ToolContext,
  input: NewFolderInput,
  guideFile: string = DEFAULT_GUIDE_FILE,
): Promise<NewFolderResult> {
  const { title, slug, purpose } = checkNewFolder(input);
  const parent = input.parent.replace(/^\/+|\/+$/g, '');
  if (parent === '' || parent.split('/').some((p) => p === '' || p === '.' || p === '..' || /[\\\0]/.test(p))) {
    throw new ValidationError('Choose a folder to create the new folder in.');
  }

  const created = resolveFilePath(ctx.config.document_roots, `${parent}/${slug}/${guideFile}`);
  const parentGuide = resolveFilePath(ctx.config.document_roots, `${parent}/${guideFile}`);

  // The person must be allowed to propose both pieces.
  requirePermission(ctx.caller, 'propose', created.prefixedPath);
  requirePermission(ctx.caller, 'propose', parentGuide.prefixedPath);

  const git = ctx.roots[created.rootName]?.git;
  if (!git?.available) throw new GitRequiredError('Proposing a new folder');

  const parentDir = dirname(join(created.root.path, parentGuide.relativePath));
  const newDir = dirname(join(created.root.path, created.relativePath));
  if (!existsSync(parentDir)) throw new ValidationError('The folder you chose does not exist.');
  if (existsSync(newDir)) throw new ValidationError('A folder with that name already exists here. Choose a different name.');

  const folderLine = `- [${title}](${slug}/${guideFile}): ${purpose}`;
  const parentGuidePath = join(created.root.path, parentGuide.relativePath);
  const parentExists = existsSync(parentGuidePath);
  const parentBefore = parentExists ? readDocument(created.root.path, parentGuide.relativePath).content : null;
  const parentContent = parentBefore !== null
    ? addFolderLine(parentBefore, folderLine)
    : `# ${parent.split('/').pop()}\n\n## Folders\n\n${folderLine}\n`;
  const newContent = `# ${title}\n\n${purpose}\n`;

  const originalBranch = await git.getCurrentBranch();
  const branch = buildProposalBranch(ctx.caller.id, created.relativePath);
  let committed = false;
  await git.createBranch(branch);
  try {
    mkdirSync(newDir, { recursive: true });
    writeDocument(created.root.path, created.relativePath, newContent);
    writeDocument(created.root.path, parentGuide.relativePath, parentContent);
    await git.commitFiles(
      [created.relativePath, parentGuide.relativePath],
      buildCommitMessage({
        operation: 'Create folder',
        target: title,
        file: created.prefixedPath,
        caller: ctx.caller.id,
        mode: 'propose',
        userMessage: purpose,
      }),
    );
    committed = true;
  } finally {
    if (!committed) {
      // Put the working files back as they were before leaving the branch.
      try { rmSync(newDir, { recursive: true, force: true }); } catch { /* best effort */ }
      try {
        if (parentBefore !== null) writeDocument(created.root.path, parentGuide.relativePath, parentBefore);
        else rmSync(parentGuidePath, { force: true });
      } catch { /* best effort */ }
    }
    // Back to where we were. The new files exist only on the proposal branch.
    await git.switchBranch(originalBranch);
    if (!committed) {
      try { await git.deleteBranch(branch); } catch { /* nothing to clean up */ }
    }
  }

  const warnings = await runPostProposeHooks(git, { branch, file: created.prefixedPath, caller: ctx.caller.id }, getLogger());
  if (warnings.length > 0) getLogger().warn('review:new-folder-hook-warnings', { branch, warnings });

  return {
    branch,
    folder: `${parent}/${slug}`,
    files: [created.prefixedPath, parentGuide.prefixedPath],
  };
}
