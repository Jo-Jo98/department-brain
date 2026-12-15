// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '@nullproof-studio/en-core';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'logging-cfg-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function load(extra: string) {
  const path = join(dir, 'config.yaml');
  writeFileSync(path, `document_roots:\n  notes:\n    path: .\n${extra}`);
  return loadConfig(path).logging;
}

describe('loadConfig: logging', () => {
  it('keeps every log file and lets only the owner read them, unless told otherwise', () => {
    expect(load('')).toMatchObject({ keep_days: null, readable_by: 'owner' });
  });
  it('carries the settings through', () => {
    expect(load('logging:\n  dir: logs\n  keep_days: 90\n  readable_by: group\n')).toMatchObject({ dir: join(dir, 'logs'), keep_days: 90, readable_by: 'group' });
  });
  it('refuses values that would remove everything or open the files to all', () => {
    expect(() => load('logging:\n  keep_days: 0\n')).toThrow();
    expect(() => load('logging:\n  readable_by: everyone\n')).toThrow();
  });
});
