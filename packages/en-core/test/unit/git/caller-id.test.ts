// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
//
// A caller id becomes one segment of a proposal branch name, and the branch
// name is parsed later to learn who proposed. These tests cover the ids that
// would be read back as someone else.
import { describe, it, expect } from 'vitest';
import { buildProposalBranch, parseProposalBranch, isUsableCallerId, ValidationError } from '@nullproof-studio/en-core';

describe('isUsableCallerId', () => {
  it('accepts the ids real sign-in services give', () => {
    for (const id of [
      '11111111-0000-4000-8000-111111111111',
      'alice@example.com',
      'Alice.Smith+sales@Example.co.uk',
      'rep', 'manager', 'agent-1', 'u_123', 'AbC-123=', 'a',
    ]) {
      expect(isUsableCallerId(id), id).toBe(true);
    }
  });

  it('refuses an id that could be read back as another id, or add a line to a commit', () => {
    for (const id of [
      'ext/alice', '/alice', 'alice/', 'a\\b', 'alice smith', ' alice', 'alice ',
      'alice\nCaller: boss', 'alice\tx', '', '.alice', '-alice', 'al..ice', 'alice.', 'alice.lock',
      'alice:1', 'alice~1', 'alice^', 'alice?', 'alice*', 'alice[1]', 'a'.repeat(129),
    ]) {
      expect(isUsableCallerId(id), JSON.stringify(id)).toBe(false);
    }
  });
});

describe('buildProposalBranch', () => {
  it('round-trips a usable id, so the proposer read back is the proposer', () => {
    const id = '11111111-0000-4000-8000-111111111111';
    const parsed = parseProposalBranch(buildProposalBranch(id, 'sops/deploy.md'), 'docs');
    expect(parsed.caller).toBe(id);
    expect(parsed.file).toBe('docs/sops/deploy.md');
  });

  it('refuses an id with a slash, which would be read back as a shorter id and another file', () => {
    expect(() => buildProposalBranch('ext/alice', 'sops/deploy.md')).toThrow(ValidationError);
    expect(() => buildProposalBranch('alice\nCaller: boss', 'sops/deploy.md')).toThrow(ValidationError);
  });
});
