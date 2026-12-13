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
    expect(c.review).toMatchObject({ enabled: false, test_login: false, session_minutes: 30, sign_in: null, folder_file: 'START-HERE.md' });
    expect(c.approval).toEqual({ allow_self_approval: false, agents_can_approve: true });
  });

  const signIn = (extra = '', redirect = 'http://localhost:3100/review/callback', issuer = 'https://login.example.com/tenant/v2.0') =>
    `transport: streamable-http\n${KEYED_CALLER}review:\n  enabled: true\n  sign_in:\n    issuer: "${issuer}"\n    client_id: "client-123"\n    redirect_uri: "${redirect}"\n${extra}`;

  it('accept a work-account sign-in, with sensible defaults', () => {
    const c = load(signIn());
    expect(c.review?.sign_in).toMatchObject({
      issuer: 'https://login.example.com/tenant/v2.0',
      client_id: 'client-123',
      client_secret_env: null,
      scopes: ['openid', 'profile'],
      subject_claim: 'preferred_username',
      algorithms: ['RS256'],
    });
  });

  it('allow a work-account sign-in on a network-facing address', () => {
    expect(() => load(`listen_host: "0.0.0.0"\n${signIn('', 'https://brain.example.com/review/callback')}`)).not.toThrow();
  });

  it('refuse the test login beside a work-account sign-in', () => {
    expect(() => load(`${signIn()}  test_login: true\n`)).toThrow(/cannot both be set/);
  });

  it('refuse a plain-http redirect address that is not localhost', () => {
    expect(() => load(signIn('', 'http://brain.example.com/review/callback'))).toThrow(/https, except on localhost/);
  });

  it('refuse a redirect address that is not the review callback', () => {
    expect(() => load(signIn('', 'http://localhost:3100/somewhere/else'))).toThrow(/\/review\/callback/);
  });

  it('refuse a plain-http issuer', () => {
    expect(() => load(signIn('', undefined, 'http://login.example.com/tenant/v2.0'))).toThrow(/issuer must use https/);
  });

  it('refuse a named secret variable that is not set, naming the variable and nothing else', () => {
    delete process.env.REVIEW_TEST_SECRET_UNSET;
    expect(() => load(signIn('    client_secret_env: "REVIEW_TEST_SECRET_UNSET"\n'))).toThrow(/REVIEW_TEST_SECRET_UNSET.*not set/);
  });

  it('accept a named secret variable that is set, without copying the secret into the config', () => {
    process.env.REVIEW_TEST_SECRET_SET = 'super-secret-value';
    const c = load(signIn('    client_secret_env: "REVIEW_TEST_SECRET_SET"\n'));
    expect(JSON.stringify(c)).not.toContain('super-secret-value');
    delete process.env.REVIEW_TEST_SECRET_SET;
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
