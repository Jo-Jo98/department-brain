// Copyright (c) 2026 Department Brain contributors. MIT License — see LICENSE
/**
 * Parse `git diff` output into before/after rows for the review page.
 *
 * The page shows everything a proposal would change, file by file, with the
 * old text on the left and the new text on the right. Hunk line counts from
 * the `@@` header decide where a hunk ends, so a content line that happens to
 * start with `---` or `diff --git` is never mistaken for a header.
 */

export interface DiffRow {
  kind: 'ctx' | 'del' | 'add' | 'chg' | 'gap';
  left?: string;
  right?: string;
  leftNo?: number;
  rightNo?: number;
}

export interface DiffFile {
  /** Path before the change, relative to the repository. Null for a new file. */
  oldPath: string | null;
  /** Path after the change. Null for a deleted file. */
  newPath: string | null;
  status: 'modified' | 'added' | 'deleted' | 'renamed';
  binary: boolean;
  rows: DiffRow[];
  /** The added lines joined with newlines, for the hidden-text scan. */
  addedText: string;
  added: number;
  removed: number;
}

function unquote(path: string): string {
  const p = path.trim();
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
    try { return JSON.parse(p) as string; } catch { return p.slice(1, -1); }
  }
  return p;
}

function stripPrefix(path: string, prefix: 'a/' | 'b/'): string | null {
  const p = unquote(path);
  if (p === '/dev/null') return null;
  return p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

/** Pair a run of removed lines with the run of added lines that follows it. */
function flush(file: DiffFile, dels: Array<[number, string]>, adds: Array<[number, string]>): void {
  const n = Math.max(dels.length, adds.length);
  for (let i = 0; i < n; i++) {
    const d = dels[i];
    const a = adds[i];
    if (d && a) file.rows.push({ kind: 'chg', left: d[1], right: a[1], leftNo: d[0], rightNo: a[0] });
    else if (d) file.rows.push({ kind: 'del', left: d[1], leftNo: d[0] });
    else if (a) file.rows.push({ kind: 'add', right: a[1], rightNo: a[0] });
  }
  dels.length = 0;
  adds.length = 0;
}

export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  const lines = text.split('\n');
  let file: DiffFile | null = null;
  const addedLines: string[] = [];

  const finish = () => {
    if (!file) return;
    file.addedText = addedLines.join('\n');
    addedLines.length = 0;
    files.push(file);
    file = null;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (line.startsWith('diff --git ')) {
      finish();
      file = { oldPath: null, newPath: null, status: 'modified', binary: false, rows: [], addedText: '', added: 0, removed: 0 };
      // Fallback paths from the header, for diffs with no ---/+++ lines.
      const m = /^diff --git (?:"a\/(.+)"|a\/(.+?)) (?:"b\/(.+)"|b\/(.+))$/.exec(line);
      if (m) {
        file.oldPath = m[1] ?? m[2] ?? null;
        file.newPath = m[3] ?? m[4] ?? null;
      }
      i++;
      continue;
    }

    if (!file) { i++; continue; }

    if (line.startsWith('new file mode')) { file.status = 'added'; file.oldPath = null; i++; continue; }
    if (line.startsWith('deleted file mode')) { file.status = 'deleted'; i++; continue; }
    if (line.startsWith('rename from ')) { file.status = 'renamed'; file.oldPath = unquote(line.slice(12)); i++; continue; }
    if (line.startsWith('rename to ')) { file.status = 'renamed'; file.newPath = unquote(line.slice(10)); i++; continue; }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) { file.binary = true; i++; continue; }
    if (line.startsWith('--- ')) { file.oldPath = stripPrefix(line.slice(4), 'a/'); i++; continue; }
    if (line.startsWith('+++ ')) {
      file.newPath = stripPrefix(line.slice(4), 'b/');
      if (file.newPath === null) file.status = 'deleted';
      i++;
      continue;
    }

    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      let oldNo = parseInt(hunk[1], 10);
      let oldLeft = hunk[2] === undefined ? 1 : parseInt(hunk[2], 10);
      let newNo = parseInt(hunk[3], 10);
      let newLeft = hunk[4] === undefined ? 1 : parseInt(hunk[4], 10);
      if (file.rows.length > 0) file.rows.push({ kind: 'gap' });
      const dels: Array<[number, string]> = [];
      const adds: Array<[number, string]> = [];
      i++;
      while (i < lines.length && (oldLeft > 0 || newLeft > 0)) {
        const body = lines[i];
        const tag = body[0];
        const content = body.slice(1);
        if (tag === '\\') { i++; continue; } // "\ No newline at end of file"
        if (tag === '-') {
          if (adds.length > 0) flush(file, dels, adds);
          dels.push([oldNo++, content]);
          oldLeft--;
          file.removed++;
        } else if (tag === '+') {
          adds.push([newNo++, content]);
          addedLines.push(content);
          newLeft--;
          file.added++;
        } else {
          flush(file, dels, adds);
          file.rows.push({ kind: 'ctx', left: content, right: content, leftNo: oldNo++, rightNo: newNo++ });
          oldLeft--;
          newLeft--;
        }
        i++;
      }
      flush(file, dels, adds);
      continue;
    }

    i++;
  }
  finish();
  return files;
}

/** Every path a diff touches, old and new, without duplicates. */
export function touchedPaths(files: DiffFile[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    if (f.oldPath) out.add(f.oldPath);
    if (f.newPath) out.add(f.newPath);
  }
  return [...out];
}
