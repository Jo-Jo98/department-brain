// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
//
// The review page with people identified by an id that never changes (for
// Microsoft Entra ID, the object id) and a name that is only shown.
//
// Covers: the name is what people see, the id is what decides; a person
// cannot approve their own change by signing in under another name; a
// sign-in without the id is refused; a refusal is logged against the person;
// and a session ends at a hard limit however much it is used.
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { simpleGit, type SimpleGit } from 'simple-git';
import { generateKeyPair, exportJWK, SignJWT, type JWK } from 'jose';
import {
  GitOperations, initSearchSchema, buildCommitMessage, initLogger, getLogger, rememberCallerName,
} from '@nullproof-studio/en-core';
import type { ResolvedConfig, RootContext } from '@nullproof-studio/en-core';
import { createMcpHttpServer, type McpHttpServerHandle } from '../../../src/http-server.js';

const CLIENT_ID = 'client-123';
const SECRET = 'test-client-secret-value';
const REDIRECT = 'http://localhost:9/review/callback';

const ALICE = '11111111-0000-4000-8000-111111111111';
const BOB = '22222222-0000-4000-8000-222222222222';
const CAROL = '33333333-0000-4000-8000-333333333333';
const STRANGER = '99999999-0000-4000-8000-999999999999';

// ---- stand-in identity provider -------------------------------------------

let idp: Server;
let idpBase: string;
let signingKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let publicJwk: JWK;
const codes = new Map<string, { nonce: string; challenge: string; claims: Record<string, unknown> }>();

beforeAll(async () => {
  initLogger({ level: 'error', dir: null }, 'en-quire');
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  idp = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', idpBase);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/.well-known/openid-configuration') {
      json(200, { issuer: idpBase, authorization_endpoint: `${idpBase}/authorize`, token_endpoint: `${idpBase}/token`, jwks_uri: `${idpBase}/keys` });
      return;
    }
    if (url.pathname === '/keys') { json(200, { keys: [publicJwk] }); return; }
    if (url.pathname === '/token' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      const issued = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!issued || form.get('client_secret') !== SECRET || challenge !== issued.challenge) {
        json(400, { error: 'invalid_grant' });
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      const idToken = await new SignJWT({ ...issued.claims, nonce: issued.nonce })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(idpBase).setAudience(CLIENT_ID).setIssuedAt(now).setExpirationTime(now + 300)
        .sign(signingKey);
      json(200, { token_type: 'Bearer', id_token: idToken });
      return;
    }
    json(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve));
  idpBase = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  process.env.STABLE_IDENTITY_TEST_SECRET = SECRET;
});

afterAll(async () => {
  delete process.env.STABLE_IDENTITY_TEST_SECRET;
  await new Promise<void>((resolve) => idp.close(() => resolve()));
});

// ---- the review server ------------------------------------------------------

let dir: string;
let g: SimpleGit;
let db: Database.Database;
let handle: McpHttpServerHandle;
let base: string;
const DEPLOY = '# Deploy\n\n## Steps\n\nRun the script.\n';

beforeEach(async () => {
  codes.clear();
  dir = mkdtempSync(join(tmpdir(), 'stable-identity-'));
  mkdirSync(join(dir, 'sops'));
  writeFileSync(join(dir, 'sops', 'deploy.md'), DEPLOY);
  g = simpleGit(dir);
  await g.init();
  await g.addConfig('user.email', 'test@example.com');
  await g.addConfig('user.name', 'Test');
  await g.addConfig('commit.gpgsign', 'false');
  await g.raw(['symbolic-ref', 'HEAD', 'refs/heads/main']);
  await g.add('.');
  await g.commit('init');

  db = new Database(':memory:');
  initSearchSchema(db);
  const config = {
    document_roots: {
      docs: { name: 'docs', path: dir, git: { enabled: true, auto_commit: true, remote: null, pr_hook: null, default_branch: null, push_proposals: false } },
    },
    database: ':memory:', transport: 'streamable-http', port: 0, listen_host: '127.0.0.1',
    search: { sync_on_start: 'blocking', batch_size: 100, semantic: { enabled: false } },
    logging: { level: 'error', dir: null },
    require_read_before_write: false,
    callers: {},
    auth: { mode: 'bearer', providers: [] },
    rbac: {
      roles: { 'sops-owner': [{ path: 'docs/sops/**', permissions: ['read', 'search', 'propose', 'approve'] }] },
      local_groups: {},
      bindings: [{ idp_role: 'sales-manager', roles: ['sops-owner'] }],
      default_role: null,
    },
    approval: { allow_self_approval: false, agents_can_approve: false },
    review: {
      enabled: true, test_login: false, session_minutes: 30, session_max_minutes: 60,
      sign_in: {
        issuer: idpBase, client_id: CLIENT_ID, client_secret_env: 'STABLE_IDENTITY_TEST_SECRET', redirect_uri: REDIRECT,
        scopes: ['openid', 'profile'], subject_claim: 'oid', display_claim: 'preferred_username', roles_claim: 'roles', algorithms: ['RS256'],
      },
    },
  } as unknown as ResolvedConfig;
  const roots: Record<string, RootContext> = { docs: { root: config.document_roots.docs, git: new GitOperations(dir, true) } };
  handle = createMcpHttpServer({ config, db, roots, realm: 'test', createMcpServer: () => { throw new Error('unused'); } });
  await new Promise<void>((resolve) => handle.httpServer.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(handle.httpServer.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => handle.httpServer.close(() => resolve()));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Reply { status: number; text: string; headers: Headers }

async function get(path: string, cookie?: string): Promise<Reply> {
  const res = await fetch(base + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

async function post(path: string, fields: Record<string, string>, cookie?: string): Promise<Reply> {
  const res = await fetch(base + path, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

const cookieNamed = (headers: Headers, name: string): string | undefined =>
  headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`) && c !== `${name}=`);

async function signInAs(claims: Record<string, unknown>): Promise<Reply> {
  const started = await get('/review/signin');
  const location = new URL(started.headers.get('location')!);
  const code = randomUUID();
  codes.set(code, { nonce: location.searchParams.get('nonce')!, challenge: location.searchParams.get('code_challenge')!, claims });
  return get(
    `/review/callback?code=${code}&state=${encodeURIComponent(location.searchParams.get('state')!)}`,
    cookieNamed(started.headers, 'dbr_signin'),
  );
}

async function sessionFor(claims: Record<string, unknown>): Promise<{ cookie: string; csrf: string; queue: string }> {
  const res = await signInAs(claims);
  expect(res.status).toBe(200);
  const cookie = cookieNamed(res.headers, 'dbr_session')!;
  const queue = await get('/review', cookie);
  return { cookie, csrf: /name="csrf" value="([0-9a-f]+)"/.exec(queue.text)![1], queue: queue.text };
}

async function propose(proposerId: string, content: string): Promise<string> {
  const branch = `propose/${proposerId}/sops/deploy.md/20260429T100000Z`;
  await g.checkoutLocalBranch(branch);
  writeFileSync(join(dir, 'sops', 'deploy.md'), content);
  await g.add('.');
  await g.commit(buildCommitMessage({ operation: 'Append to section', target: 'Steps', file: 'docs/sops/deploy.md', caller: proposerId, mode: 'propose' }));
  await g.checkout('main');
  return branch;
}

const manager = (oid: string, username: string) => ({ oid, sub: `pairwise-${oid}`, preferred_username: username, roles: ['sales-manager'] });
const changeUrl = (branch: string) => `/review/change?root=docs&branch=${encodeURIComponent(branch)}`;
const unchanged = () => readFileSync(join(dir, 'sops', 'deploy.md'), 'utf-8') === DEPLOY;

describe('the name is shown, the id decides', () => {
  it('greets the person by name and lists a change by the name of who asked', async () => {
    // The tool door remembered Bob's name when his AI tool signed in.
    rememberCallerName(db, { id: BOB, name: 'bob@example.com' });
    const branch = await propose(BOB, `${DEPLOY}\nThen check the logs.\n`);
    const s = await sessionFor(manager(ALICE, 'alice@example.com'));
    expect(s.queue).toContain('Signed in as alice@example.com');
    expect(s.queue).toContain('Asked by bob@example.com');
    expect(s.queue).not.toContain(`Asked by ${BOB}`);
    // Where it matters exactly who, the page gives the id as well.
    const page = await get(changeUrl(branch), s.cookie);
    expect(page.text).toContain(`bob@example.com <span class="muted">(ID ${BOB})</span>`);
  });

  it('falls back to the id when no name was ever seen for the person who asked', async () => {
    await propose(BOB, `${DEPLOY}\nMore.\n`);
    const s = await sessionFor(manager(ALICE, 'alice@example.com'));
    expect(s.queue).toContain(`Asked by ${BOB}`);
  });

  it('records both people in history by id, with the name beside it', async () => {
    rememberCallerName(db, { id: BOB, name: 'bob@example.com' });
    const branch = await propose(BOB, `${DEPLOY}\nThen check the logs.\n`);
    const s = await sessionFor(manager(ALICE, 'alice@example.com'));
    expect((await post('/review/approve', { csrf: s.csrf, root: 'docs', branch }, s.cookie)).status).toBe(303);
    const msg = (await g.raw(['log', '-1', '--format=%B', 'main'])).trim();
    expect(msg).toContain(`Approved-by: ${ALICE} (alice@example.com)`);
    expect(msg).toContain(`Proposed-by: ${BOB} (bob@example.com)`);
    const after = await get('/review', s.cookie);
    expect(after.text).toContain('Approved by alice@example.com');
    expect(after.text).toContain('asked by bob@example.com');
  });
});

describe('nobody approves their own change, whatever name they sign in with', () => {
  it('refuses the same person under a new username', async () => {
    const branch = await propose(ALICE, `${DEPLOY}\nMine.\n`);
    const s = await sessionFor(manager(ALICE, 'alice.renamed@example.com'));
    expect(s.queue).toContain('Your changes, waiting for someone else');
    expect(s.queue).toContain('Nothing is waiting for you.');
    expect((await get(changeUrl(branch), s.cookie)).text).toContain('You asked for this change, so someone else has to approve it.');
    expect((await post('/review/approve', { csrf: s.csrf, root: 'docs', branch }, s.cookie)).status).toBe(403);
    expect(unchanged()).toBe(true);
  });

  it('lets a different person approve even when they have been given the same username', async () => {
    rememberCallerName(db, { id: ALICE, name: 'alice@example.com' });
    const branch = await propose(ALICE, `${DEPLOY}\nMine.\n`);
    const s = await sessionFor(manager(CAROL, 'alice@example.com'));
    expect(s.queue).not.toContain('Your changes, waiting for someone else');
    expect((await post('/review/approve', { csrf: s.csrf, root: 'docs', branch }, s.cookie)).status).toBe(303);
    expect(unchanged()).toBe(false);
    const msg = (await g.raw(['log', '-1', '--format=%B', 'main'])).trim();
    expect(msg).toContain(`Approved-by: ${CAROL} (alice@example.com)`);
    expect(msg).toContain(`Proposed-by: ${ALICE} (alice@example.com)`);
  });
});

describe('a sign-in that is refused', () => {
  it('refuses a sign-in whose token has no id, though it has a username and a sub', async () => {
    const res = await signInAs({ sub: 'pairwise-x', preferred_username: 'alice@example.com', roles: ['sales-manager'] });
    expect(res.status).toBe(401);
    expect(cookieNamed(res.headers, 'dbr_session')).toBeUndefined();
  });

  it('logs a genuine person with no role against their id and name, and shows neither on the page', async () => {
    const warn = vi.spyOn(getLogger(), 'warn');
    const res = await signInAs({ oid: STRANGER, preferred_username: 'stranger@example.com', roles: [] });
    expect(res.status).toBe(403);
    expect(res.text).toContain('have not been given access');
    expect(res.text).not.toContain(STRANGER);
    expect(res.text).not.toContain('stranger@example.com');
    expect(warn).toHaveBeenCalledWith('review:login-failed', expect.objectContaining({
      reason: 'no_access', caller: STRANGER, caller_name: 'stranger@example.com',
    }));
  });
});

describe('how long a session lasts', () => {
  it('ends at the hard limit even when it has been in use all along', async () => {
    const s = await sessionFor(manager(ALICE, 'alice@example.com'));
    const signedInAt = Date.now();
    const clock = vi.spyOn(Date, 'now');
    const at = (minutes: number) => clock.mockReturnValue(signedInAt + minutes * 60_000);

    // Used every 29 minutes, so it never reaches the 30-minute idle limit.
    at(29);
    expect((await get('/review', s.cookie)).text).toContain('Signed in as alice@example.com');
    at(58);
    expect((await get('/review', s.cookie)).text).toContain('Signed in as alice@example.com');
    // Past the 60-minute hard limit, three minutes after it was last used.
    at(61);
    const ended = await get('/review', s.cookie);
    expect(ended.text).toContain('Sign in with your work account');
    expect(ended.text).not.toContain('Signed in as');
    // And it stays ended.
    at(62);
    expect((await post('/review/approve', { csrf: s.csrf, root: 'docs', branch: 'x' }, s.cookie)).status).toBe(401);
  });

  it('keeps the browser cookie in step: the idle limit from each request, never past the hard limit', async () => {
    const maxAge = (r: Reply): number => {
      const raw = r.headers.getSetCookie().find((c) => c.startsWith('dbr_session='))!;
      return Number(/Max-Age=(\d+)/.exec(raw)![1]);
    };
    const s = await sessionFor(manager(ALICE, 'alice@example.com'));
    const signedInAt = Date.now();
    const clock = vi.spyOn(Date, 'now');
    // Ten minutes in: the cookie is renewed for the full 30-minute idle limit.
    clock.mockReturnValue(signedInAt + 10 * 60_000);
    expect(maxAge(await get('/review', s.cookie))).toBeGreaterThan(29 * 60);
    // Fifty minutes in: only ten minutes are left before the 60-minute hard limit.
    clock.mockReturnValue(signedInAt + 35 * 60_000);
    await get('/review', s.cookie);
    clock.mockReturnValue(signedInAt + 50 * 60_000);
    const late = maxAge(await get('/review', s.cookie));
    expect(late).toBeGreaterThan(9 * 60);
    expect(late).toBeLessThanOrEqual(10 * 60);
  });

  it('clears the cookie on sign-out', async () => {
    const s = await sessionFor(manager(ALICE, 'alice@example.com'));
    const out = await post('/review/logout', { csrf: s.csrf }, s.cookie);
    const raw = out.headers.getSetCookie().filter((c) => c.startsWith('dbr_session='));
    expect(raw).toHaveLength(1);
    expect(raw[0]).toContain('dbr_session=;');
    expect(raw[0]).toContain('Max-Age=0');
  });

  it('still ends after 30 minutes without use', async () => {
    const s = await sessionFor(manager(ALICE, 'alice@example.com'));
    const signedInAt = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(signedInAt + 31 * 60_000);
    expect((await get('/review', s.cookie)).text).toContain('Sign in with your work account');
  });
});
