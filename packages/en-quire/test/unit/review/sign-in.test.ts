// Copyright (c) 2026 Department Brain contributors. MIT License — see LICENSE
//
// Work-account sign-in, end to end against a stand-in identity provider that
// behaves like a real one: discovery document, published keys, a token
// endpoint that checks PKCE and the client secret, and signed ID tokens.
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { simpleGit, type SimpleGit } from 'simple-git';
import { generateKeyPair, exportJWK, SignJWT, type JWK } from 'jose';
import { GitOperations, initSearchSchema, buildCommitMessage } from '@nullproof-studio/en-core';
import type { ResolvedConfig, RootContext } from '@nullproof-studio/en-core';
import { createMcpHttpServer, type McpHttpServerHandle } from '../../../src/http-server.js';

const CLIENT_ID = 'client-123';
const SECRET = 'test-client-secret-value';
const REDIRECT = 'http://localhost:9/review/callback';
const CALLER_KEY = 'k-agent-000000000000000000000000000000001';

// ---- stand-in identity provider -------------------------------------------

type CryptoKeyLike = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

interface Issued {
  nonce: string;
  challenge: string;
  claims: Record<string, unknown>;
  tamper: { aud?: string; nonce?: string; expiresIn?: number; wrongKey?: boolean; refuse?: boolean };
}

let idp: Server;
let idpBase: string;
let signingKey: CryptoKeyLike;
let otherKey: CryptoKeyLike;
let publicJwk: JWK;
const codes = new Map<string, Issued>();
let lastTokenRequest: URLSearchParams | null = null;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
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
      lastTokenRequest = form;
      const issued = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!issued || issued.tamper.refuse || form.get('grant_type') !== 'authorization_code' || form.get('client_id') !== CLIENT_ID ||
          form.get('client_secret') !== SECRET || form.get('redirect_uri') !== REDIRECT || challenge !== issued.challenge) {
        json(400, { error: 'invalid_grant', error_description: 'AADSTS-style detail that must never reach the page' });
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      const idToken = await new SignJWT({ ...issued.claims, nonce: issued.tamper.nonce ?? issued.nonce })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(idpBase)
        .setAudience(issued.tamper.aud ?? CLIENT_ID)
        .setIssuedAt(now)
        .setExpirationTime(now + (issued.tamper.expiresIn ?? 300))
        .sign(issued.tamper.wrongKey ? otherKey : signingKey);
      json(200, { token_type: 'Bearer', access_token: 'unused', id_token: idToken });
      return;
    }
    json(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve));
  idpBase = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  process.env.REVIEW_SIGN_IN_TEST_SECRET = SECRET;
});

afterAll(async () => {
  delete process.env.REVIEW_SIGN_IN_TEST_SECRET;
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
  lastTokenRequest = null;
  dir = mkdtempSync(join(tmpdir(), 'review-sign-in-'));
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
    // An agent's key. It must not open the review page once a work-account sign-in is configured.
    callers: { agent: { key: CALLER_KEY, scopes: [{ path: '**', permissions: ['read', 'search', 'propose', 'approve'] }] } },
    auth: { mode: 'bearer', providers: [] },
    rbac: {
      roles: {
        'sops-owner': [{ path: 'docs/sops/**', permissions: ['read', 'search', 'approve'] }],
        'sops-rep': [{ path: 'docs/sops/**', permissions: ['read', 'search', 'propose'] }],
      },
      local_groups: {},
      bindings: [
        { idp_role: 'sales-manager', roles: ['sops-owner'] },
        { idp_role: 'sales-rep', roles: ['sops-rep'] },
      ],
      default_role: null,
    },
    approval: { allow_self_approval: false, agents_can_approve: false },
    review: {
      enabled: true, test_login: false, session_minutes: 30,
      sign_in: {
        issuer: idpBase, client_id: CLIENT_ID, client_secret_env: 'REVIEW_SIGN_IN_TEST_SECRET', redirect_uri: REDIRECT,
        scopes: ['openid', 'profile'], subject_claim: 'preferred_username', roles_claim: 'roles', algorithms: ['RS256'],
      },
    },
  } as unknown as ResolvedConfig;
  const roots: Record<string, RootContext> = { docs: { root: config.document_roots.docs, git: new GitOperations(dir, true) } };
  handle = createMcpHttpServer({ config, db, roots, realm: 'test', createMcpServer: () => { throw new Error('unused'); } });
  await new Promise<void>((resolve) => handle.httpServer.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(handle.httpServer.address() as AddressInfo).port}`;
});

afterEach(async () => {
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

/** Click "Sign in with your work account": returns what the provider was sent and the browser's cookie. */
async function begin(): Promise<{ params: URLSearchParams; target: string; signInCookie: string; raw: string }> {
  const res = await get('/review/signin');
  expect(res.status).toBe(303);
  const location = new URL(res.headers.get('location')!);
  return {
    params: location.searchParams,
    target: `${location.origin}${location.pathname}`,
    signInCookie: cookieNamed(res.headers, 'dbr_signin')!,
    raw: res.headers.getSetCookie().find((c) => c.startsWith('dbr_signin='))!,
  };
}

/** The person signs in at the provider, which sends the browser back with a code. */
async function signInAs(claims: Record<string, unknown>, tamper: Issued['tamper'] = {}, opts: { withCookie?: boolean } = {}): Promise<Reply> {
  const started = await begin();
  const code = randomUUID();
  codes.set(code, { nonce: started.params.get('nonce')!, challenge: started.params.get('code_challenge')!, claims, tamper });
  const state = started.params.get('state')!;
  return get(`/review/callback?code=${code}&state=${encodeURIComponent(state)}`, opts.withCookie === false ? undefined : started.signInCookie);
}

const MANAGER = { sub: 'u-1', preferred_username: 'alice@example.com', roles: ['sales-manager'] };
const REP = { sub: 'u-2', preferred_username: 'bob@example.com', roles: ['sales-rep'] };

async function sessionFor(claims: Record<string, unknown>): Promise<{ cookie: string; csrf: string; queue: string }> {
  const res = await signInAs(claims);
  expect(res.status).toBe(200);
  const cookie = cookieNamed(res.headers, 'dbr_session')!;
  const queue = await get('/review', cookie);
  return { cookie, csrf: /name="csrf" value="([0-9a-f]+)"/.exec(queue.text)![1], queue: queue.text };
}

async function propose(proposer: string, content: string): Promise<string> {
  const branch = `propose/${proposer}/sops/deploy.md/20260429T100000Z`;
  await g.checkoutLocalBranch(branch);
  writeFileSync(join(dir, 'sops', 'deploy.md'), content);
  await g.add('.');
  await g.commit(buildCommitMessage({ operation: 'Append to section', target: 'Steps', file: 'docs/sops/deploy.md', caller: proposer, mode: 'propose' }));
  await g.checkout('main');
  return branch;
}

describe('the sign-in page', () => {
  it('offers the work-account button and no key form', async () => {
    const res = await get('/review');
    expect(res.text).toContain('Sign in with your work account');
    expect(res.text).not.toContain('name="key"');
  });

  it('ignores a caller key, so an agent cannot sign in with the key it holds', async () => {
    const res = await post('/review/login', { key: CALLER_KEY });
    expect(res.status).toBe(401);
    expect(cookieNamed(res.headers, 'dbr_session')).toBeUndefined();
  });
});

describe('starting a sign-in', () => {
  it('sends the browser to the provider with a full, protected request', async () => {
    const { params, target, raw } = await begin();
    expect(target).toBe(`${idpBase}/authorize`);
    expect(params.get('client_id')).toBe(CLIENT_ID);
    expect(params.get('response_type')).toBe('code');
    expect(params.get('redirect_uri')).toBe(REDIRECT);
    expect(params.get('scope')).toBe('openid profile');
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('prompt')).toBe('select_account');
    expect(params.get('state')!.length).toBeGreaterThanOrEqual(40);
    expect(params.get('nonce')!.length).toBeGreaterThanOrEqual(40);
    expect(params.get('code_challenge')!.length).toBe(43);
    expect(raw).toContain('HttpOnly');
    expect(raw).toContain('SameSite=Lax');
  });

  it('never sends the secret or the PKCE verifier to the browser', async () => {
    const res = await get('/review/signin');
    expect(res.headers.get('location')).not.toContain(SECRET);
    expect(res.headers.get('location')).not.toContain('code_verifier');
  });

  it('uses fresh values every time', async () => {
    const a = await begin();
    const b = await begin();
    for (const k of ['state', 'nonce', 'code_challenge']) expect(a.params.get(k)).not.toBe(b.params.get(k));
  });
});

describe('completing a sign-in', () => {
  it('signs the person in, proves the code with PKCE and the secret, and moves on with a strict cookie', async () => {
    const res = await signInAs(MANAGER);
    expect(res.status).toBe(200);
    expect(res.text).toContain('<meta http-equiv="refresh" content="0; url=/review">');
    const raw = res.headers.getSetCookie().find((c) => c.startsWith('dbr_session='))!;
    expect(raw).toContain('HttpOnly');
    expect(raw).toContain('SameSite=Strict');
    expect(res.headers.getSetCookie().some((c) => c.startsWith('dbr_signin=;'))).toBe(true);
    expect(lastTokenRequest!.get('grant_type')).toBe('authorization_code');
    expect(lastTokenRequest!.get('client_secret')).toBe(SECRET);
    expect(lastTokenRequest!.get('code_verifier')!.length).toBeGreaterThanOrEqual(43);
    const queue = await get('/review', cookieNamed(res.headers, 'dbr_session'));
    expect(queue.text).toContain('Signed in as alice@example.com');
  });

  it('gives the person what their role grants: a manager can approve, and history names them', async () => {
    const branch = await propose('bob@example.com', `${DEPLOY}\nThen check the logs.\n`);
    const s = await sessionFor(MANAGER);
    expect(s.queue).toContain('docs/sops/deploy.md');
    const res = await post('/review/approve', { csrf: s.csrf, root: 'docs', branch }, s.cookie);
    expect(res.status).toBe(303);
    expect(readFileSync(join(dir, 'sops', 'deploy.md'), 'utf-8')).toContain('Then check the logs.');
    const msg = (await g.raw(['log', '-1', '--format=%B', 'main'])).trim();
    expect(msg).toContain('Approved-by: alice@example.com');
    expect(msg).toContain('Proposed-by: bob@example.com');
  });

  it('does not let a rep approve', async () => {
    const branch = await propose('carol@example.com', `${DEPLOY}\nMore.\n`);
    const s = await sessionFor(REP);
    expect(s.queue).toContain('Nothing is waiting for you.');
    expect((await post('/review/approve', { csrf: s.csrf, root: 'docs', branch }, s.cookie)).status).toBe(404);
    expect(readFileSync(join(dir, 'sops', 'deploy.md'), 'utf-8')).toBe(DEPLOY);
  });

  it('stops a manager approving their own change, matching the name whatever its capitals', async () => {
    const branch = await propose('Alice@Example.com', `${DEPLOY}\nMine.\n`);
    const s = await sessionFor(MANAGER);
    const res = await post('/review/approve', { csrf: s.csrf, root: 'docs', branch }, s.cookie);
    expect(res.status).toBe(403);
    expect(readFileSync(join(dir, 'sops', 'deploy.md'), 'utf-8')).toBe(DEPLOY);
  });

  it('refuses a real person who has been given no role', async () => {
    const res = await signInAs({ sub: 'u-9', preferred_username: 'stranger@example.com', roles: [] });
    expect(res.status).toBe(403);
    expect(res.text).toContain('have not been given access');
    expect(cookieNamed(res.headers, 'dbr_session')).toBeUndefined();
  });
});

describe('a sign-in that should not be trusted', () => {
  const refused = (res: Reply) => {
    expect(res.status).toBe(401);
    expect(cookieNamed(res.headers, 'dbr_session')).toBeUndefined();
  };

  it('is refused when the token was made for a different application', async () => {
    refused(await signInAs(MANAGER, { aud: 'some-other-client' }));
  });

  it('is refused when the token was signed with a key the provider does not publish', async () => {
    refused(await signInAs(MANAGER, { wrongKey: true }));
  });

  it('is refused when the token has expired', async () => {
    refused(await signInAs(MANAGER, { expiresIn: -120 }));
  });

  it('is refused when the token belongs to a different sign-in (nonce)', async () => {
    refused(await signInAs(MANAGER, { nonce: 'a-nonce-from-somewhere-else' }));
  });

  it('is refused in a browser that did not start it', async () => {
    const res = await signInAs(MANAGER, {}, { withCookie: false });
    refused(res);
    expect(res.text).toContain('different browser');
  });

  it('is refused for a state this server never issued', async () => {
    refused(await get('/review/callback?code=abc&state=made-up-state'));
  });

  it('cannot be completed twice with the same state', async () => {
    const started = await begin();
    const state = encodeURIComponent(started.params.get('state')!);
    for (const code of ['c1', 'c2']) {
      codes.set(code, { nonce: started.params.get('nonce')!, challenge: started.params.get('code_challenge')!, claims: MANAGER, tamper: {} });
    }
    expect((await get(`/review/callback?code=c1&state=${state}`, started.signInCookie)).status).toBe(200);
    refused(await get(`/review/callback?code=c2&state=${state}`, started.signInCookie));
  });

  it('reports a refusal by the provider without showing the provider\'s own wording', async () => {
    const res = await signInAs(MANAGER, { refuse: true });
    refused(res);
    expect(res.text).toContain('refused the request');
    expect(res.text).not.toContain('AADSTS');
  });

  it('does not reflect text from the address when the provider reports an error', async () => {
    const res = await get('/review/callback?error=access_denied&error_description=%3Cscript%3Ealert(1)%3C%2Fscript%3E&state=x');
    expect(res.status).toBe(400);
    expect(res.text).toContain('cancelled or did not finish');
    expect(res.text).not.toContain('alert(1)');
    expect(res.text).not.toContain('access_denied');
  });
});

describe('signing out', () => {
  it('ends the review session and says the work account is still signed in', async () => {
    const s = await sessionFor(MANAGER);
    const res = await post('/review/logout', { csrf: s.csrf }, s.cookie);
    expect(res.text).toContain('still signed in to your work account');
    expect((await get('/review', s.cookie)).text).toContain('Sign in with your work account');
  });
});
