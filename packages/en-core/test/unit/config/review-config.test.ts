// Copyright (c) 2026 Department Brain contributors. MIT License — see LICENSE
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig, agentVisibleTools } from '@nullproof-studio/en-core';
import type { ResolvedConfig, ToolDefinition } from '@nullproof-studio/en-core';

let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'review-config-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const KEYED_CALLER = `callers:
  owner:
    key: "k-owner-0000000000000000000000000000000002"
    scopes:
      - path: "**"
        permissions: [read, approve]
`;

function load(extra: string): ResolvedConfig {
  const path = join(dir, 'en-quire.config.yaml');
  writeFileSync(path, `document_roots:\n  docs:\n    path: ${dir}\n${extra}`);
  return loadConfig(path);
}

describe('review and approval settings', () => {
  it('default to the review page off and the approve tools on', () => {
    const c = load('');
    expect(c.review).toEqual({ enabled: false, test_login: false, session_minutes: 30 });
    expect(c.approval).toEqual({ allow_self_approval: false, agents_can_approve: true });
  });

  it('accept the review page with the test login on loopback', () => {
    const c = load(`transport: streamable-http\n${KEYED_CALLER}review:\n  enabled: true\n  test_login: true\napproval:\n  agents_can_approve: false\n`);
    expect(c.review?.enabled).toBe(true);
    expect(c.approval?.agents_can_approve).toBe(false);
  });

  it('refuse the review page over stdio', () => {
    expect(() => load('review:\n  enabled: true\n  test_login: true\n')).toThrow(/streamable-http/);
  });

  it('refuse the review page with no sign-in method', () => {
    expect(() => load(`transport: streamable-http\n${KEYED_CALLER}review:\n  enabled: true\n`)).toThrow(/sign-in method/);
  });

  it('refuse the test login on a network-facing address', () => {
    expect(() => load(`transport: streamable-http\nlisten_host: "0.0.0.0"\n${KEYED_CALLER}review:\n  enabled: true\n  test_login: true\n`))
      .toThrow(/local testing only/);
  });

  it('refuse to remove the approve tools when there is no review page', () => {
    expect(() => load('approval:\n  agents_can_approve: false\n')).toThrow(/no proposal could ever be approved/i);
  });
});

describe('agentVisibleTools', () => {
  const tool = (name: string) => ({ name }) as ToolDefinition;
  const tools = ['doc_read', 'doc_proposals_list', 'doc_proposal_diff', 'doc_proposal_approve', 'doc_proposal_reject', 'text_proposal_approve', 'text_proposal_reject']
    .map(tool);
  const names = (config: Partial<ResolvedConfig>) => agentVisibleTools(tools, config as ResolvedConfig).map((t) => t.name);

  it('offers every tool by default', () => {
    expect(names({})).toHaveLength(7);
    expect(names({ approval: { allow_self_approval: false, agents_can_approve: true } })).toHaveLength(7);
  });

  it('leaves out approve and reject when agents cannot approve, and keeps list and diff', () => {
    expect(names({ approval: { allow_self_approval: false, agents_can_approve: false } }))
      .toEqual(['doc_read', 'doc_proposals_list', 'doc_proposal_diff']);
  });
});
