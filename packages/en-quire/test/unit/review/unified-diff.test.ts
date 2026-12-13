// Copyright (c) 2026 Department Brain contributors. MIT License — see LICENSE
import { describe, it, expect } from 'vitest';
import { parseUnifiedDiff, touchedPaths } from '../../../src/review/unified-diff.js';

const MODIFIED = `diff --git a/sops/deploy.md b/sops/deploy.md
index 1111111..2222222 100644
--- a/sops/deploy.md
+++ b/sops/deploy.md
@@ -1,5 +1,6 @@
 # Deploy

 ## Steps
-Run the script.
+Run the script twice.
+Then check the logs.
 Done.
`;

describe('parseUnifiedDiff', () => {
  it('parses a modified file into before/after rows', () => {
    const [f] = parseUnifiedDiff(MODIFIED);
    expect(f.status).toBe('modified');
    expect(f.oldPath).toBe('sops/deploy.md');
    expect(f.newPath).toBe('sops/deploy.md');
    expect(f.added).toBe(2);
    expect(f.removed).toBe(1);
    expect(f.addedText).toBe('Run the script twice.\nThen check the logs.');
    expect(f.rows.map((r) => r.kind)).toEqual(['ctx', 'ctx', 'ctx', 'chg', 'add', 'ctx']);
    const chg = f.rows[3];
    expect(chg).toMatchObject({ left: 'Run the script.', right: 'Run the script twice.', leftNo: 4, rightNo: 4 });
    expect(f.rows[4]).toMatchObject({ right: 'Then check the logs.', rightNo: 5 });
    expect(f.rows[5]).toMatchObject({ left: 'Done.', leftNo: 5, rightNo: 6 });
  });

  it('parses a new file', () => {
    const [f] = parseUnifiedDiff(`diff --git a/new.md b/new.md
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/new.md
@@ -0,0 +1,2 @@
+# New
+Body.
`);
    expect(f.status).toBe('added');
    expect(f.oldPath).toBeNull();
    expect(f.newPath).toBe('new.md');
    expect(f.rows.map((r) => r.kind)).toEqual(['add', 'add']);
  });

  it('parses a deleted file', () => {
    const [f] = parseUnifiedDiff(`diff --git a/old.md b/old.md
deleted file mode 100644
index 3333333..0000000
--- a/old.md
+++ /dev/null
@@ -1,2 +0,0 @@
-# Old
-Body.
`);
    expect(f.status).toBe('deleted');
    expect(f.oldPath).toBe('old.md');
    expect(f.newPath).toBeNull();
    expect(f.removed).toBe(2);
  });

  it('parses a pure rename, which has no hunks', () => {
    const [f] = parseUnifiedDiff(`diff --git a/a/one.md b/b/two.md
similarity index 100%
rename from a/one.md
rename to b/two.md
`);
    expect(f.status).toBe('renamed');
    expect(f.oldPath).toBe('a/one.md');
    expect(f.newPath).toBe('b/two.md');
    expect(f.rows).toEqual([]);
  });

  it('parses several files and lists every path touched', () => {
    const files = parseUnifiedDiff(`${MODIFIED}diff --git a/hr/pay.md b/hr/pay.md
index 4444444..5555555 100644
--- a/hr/pay.md
+++ b/hr/pay.md
@@ -1 +1 @@
-Old.
+New.
`);
    expect(files).toHaveLength(2);
    expect(touchedPaths(files)).toEqual(['sops/deploy.md', 'hr/pay.md']);
  });

  it('does not mistake content that looks like a header for a new file', () => {
    const [f, ...rest] = parseUnifiedDiff(`diff --git a/x.md b/x.md
index 1..2 100644
--- a/x.md
+++ b/x.md
@@ -1,2 +1,4 @@
 keep
-diff --git a/fake b/fake
+--- a/not-a-header
+diff --git a/hr/pay.md b/hr/pay.md
+@@ -1 +1 @@
 end
`);
    expect(rest).toEqual([]);
    expect(f.newPath).toBe('x.md');
    expect(f.added).toBe(3);
    expect(f.removed).toBe(1);
    expect(touchedPaths([f])).toEqual(['x.md']);
  });

  it('separates hunks with a gap and skips the no-newline marker', () => {
    const [f] = parseUnifiedDiff(`diff --git a/x.md b/x.md
--- a/x.md
+++ b/x.md
@@ -1 +1 @@
-a
+b
@@ -10 +10 @@
-c
\\ No newline at end of file
+d
\\ No newline at end of file
`);
    expect(f.rows.map((r) => r.kind)).toEqual(['chg', 'gap', 'chg']);
    expect(f.rows[2]).toMatchObject({ left: 'c', right: 'd', leftNo: 10, rightNo: 10 });
  });

  it('marks a binary file', () => {
    const [f] = parseUnifiedDiff(`diff --git a/logo.png b/logo.png
index 1..2 100644
Binary files a/logo.png and b/logo.png differ
`);
    expect(f.binary).toBe(true);
  });

  it('returns nothing for an empty diff', () => {
    expect(parseUnifiedDiff('')).toEqual([]);
  });
});
