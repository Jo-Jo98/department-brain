// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
//
// The tool door over real HTTP, with tokens shaped like Microsoft Entra ID's.
// A local key server stands in for the identity provider.
//
// Covers what the unit tests cannot: that the checks hold at the door itself,
// and that a session which is already open follows the person's role. The
// second point matters because a token is renewed many times in the life of
// one session, and the role in it can change in between.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { generateKeyPair, exportJWK, SignJWT, type JWK } from 'jose';
import {
  initSearchSchema,
  GitOperations,
  ToolRegistry,
  attachRegistry,
  initLogger,
  callerNameOf,
} from '@nullproof-studio/en-core';
import type { ResolvedConfig, RootContext, CallerIdentity, ToolContext } from '@nullproof-studio/en-core';
import '../../src/parsers/markdown-parser.js';
import { registerEnQuireTools } from '../../src/plugin.js';
import { createMcpHttpServer } from '../../src/http-server.js';

const AUDIENCE = 'brain-app';
const TOOL = 'registered-tool';
const ALEX = '11111111-0000-4000-8000-111111111111';
const SAM = '22222222-0000-4000-8000-222222222222';

let keyServer: Server;
let issuer: string;
let jwksUri: string;
let privateKey: CryptoKey;

let rootDir: string;
let db: Database.Database;
let baseUrl: string;
let httpServer: ReturnType<typeof createMcpHttpServer>['httpServer'];
let sessions: ReturnType<typeof createMcpHttpServer>['sessions'];

function makeMcpServer(deps: { config: ResolvedConfig; db: Database.Database; roots: Record<string, RootContext>; caller: CallerIdentity }): McpServer {
  const server = new McpServer({ name: 'token-door-test', version: '0.0.0' });
  const ctx: ToolContext = { config: deps.config, roots: deps.roots, caller: deps.caller, db: deps.db };
  const registry = new ToolRegistry();
  registerEnQuireTools(registry);
  attachRegistry(server, registry, ctx);
  return server;
}

function makeConfig(blocked: string[] = []): ResolvedConfig {
  return {
    document_roots: {
      brain: { name: 'brain', path: rootDir, git: { enabled: false, auto_commit: false, remote: null, pr_hook: null } },
    },
    database: ':memory:', transport: 'streamable-http', port: 0, listen_host: '127.0.0.1',
    search: { sync_on_start: 'blocking', batch_size: 100, semantic: { enabled: false } },
    logging: { level: 'error', dir: null },
    callers: {},
    require_read_before_write: false,
    approval: { allow_self_approval: false, agents_can_approve: true },
    rbac: {
      roles: {
        manager: [{ path: 'brain/**', permissions: ['read', 'search'] }],
        rep: [{ path: 'brain/playbooks/**', permissions: ['read', 'search'] }],
      },
      local_groups: {},
      bindings: [
        { idp_role: 'sales-manager', roles: ['manager'] },
        { idp_role: 'sales-rep', roles: ['rep'] },
      ],
      default_role: null,
      blocked_subjects: blocked,
    },
    auth: {
      mode: 'oauth-external',
      resource: 'http://localhost/mcp',
      providers: [{
        issuer, jwks_uri: jwksUri, audience: AUDIENCE, algorithms: ['RS256'],
        subject_claim: 'oid', display_claim: 'preferred_username', roles_claim: 'roles',
        scopes: [`api://${AUDIENCE}/brain.access`],
        required_scopes: ['brain.access'],
        allowed_clients: [TOOL],
      }],
    },
  } as unknown as ResolvedConfig;
}

async function start(blocked: string[] = []): Promise<void> {
  const config = makeConfig(blocked);
  const roots: Record<string, RootContext> = {
    brain: { root: config.document_roots.brain, git: new GitOperations(rootDir, false) },
  };
  const built = createMcpHttpServer({ config, db, roots, createMcpServer: makeMcpServer, realm: 'test' });
  httpServer = built.httpServer;
  sessions = built.sessions;
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
}

// A token like the one Entra gives an AI tool acting for a signed-in person.
// A value of undefined removes the claim.
async function token(change: Record<string, unknown> = {}): Promise<string> {
  const claims: Record<string, unknown> = {
    oid: ALEX, sub: 'pairwise-abc', preferred_username: 'alex@example.com',
    roles: ['sales-manager'], scp: 'brain.access', azp: TOOL, ...change,
  };
  for (const k of Object.keys(claims)) if (claims[k] === undefined) delete claims[k];
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuedAt().setIssuer(issuer).setAudience(AUDIENCE).setExpirationTime('1h')
    .sign(privateKey);
}

async function knock(bearer: string | null): Promise<{ status: number; reason?: string }> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    }),
  });
  const text = await res.text();
  let reason: string | undefined;
  try { reason = (JSON.parse(text) as { reason?: string }).reason; } catch { /* a successful answer is a stream */ }
  return { status: res.status, reason };
}

/** A client whose token can be swapped while its session stays open. */
async function connect(first: string): Promise<{ client: Client; use: (next: string) => void }> {
  let current = first;
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${current}`);
      return fetch(input, { ...init, headers });
    },
  });
  const client = new Client({ name: 'token-door-test', version: '0.0.0' });
  await client.connect(transport);
  return { client, use: (next) => { current = next; } };
}

async function read(client: Client, file: string): Promise<{ ok: boolean; text: string }> {
  const res = await client.callTool({ name: 'doc_read', arguments: { file } });
  const text = ((res.content ?? []) as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
  return { ok: !res.isError, text };
}

beforeEach(async () => {
  initLogger({ level: 'error', dir: null }, 'en-quire');
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey as CryptoKey;
  const publicJwk: JWK = { ...(await exportJWK(pair.publicKey)), alg: 'RS256', use: 'sig', kid: 'k1' };
  keyServer = createServer((req, res) => {
    if (req.url === '/keys') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [publicJwk] }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => keyServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (keyServer.address() as AddressInfo).port;
  issuer = `http://127.0.0.1:${port}/tenant/v2.0`;
  jwksUri = `http://127.0.0.1:${port}/keys`;

  rootDir = mkdtempSync(join(tmpdir(), 'token-door-'));
  mkdirSync(join(rootDir, 'playbooks'));
  mkdirSync(join(rootDir, 'pricing'));
  writeFileSync(join(rootDir, 'playbooks', 'call.md'), '# Call\n\nOpen with a question.\n');
  writeFileSync(join(rootDir, 'pricing', 'floor.md'), '# Floor\n\nMARKERWORD is the lowest price.\n');
  db = new Database(':memory:');
  initSearchSchema(db);
});

afterEach(async () => {
  // A client whose last call was refused still holds its stream open. Drop
  // every connection so the servers can close.
  for (const server of [httpServer, keyServer]) {
    if (!server) continue;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  db?.close();
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

describe('the tool door: who is let in', () => {
  beforeEach(() => start());

  it('lets in a registered tool acting for a person with a role, and knows them by id and by name', async () => {
    const res = await knock(await token());
    expect(res.status).toBe(200);
    const session = [...sessions.values()][0];
    expect(session.callerId).toBe(ALEX);
    expect(session.caller.name).toBe('alex@example.com');
    expect(callerNameOf(db, ALEX)).toBe('alex@example.com');
  });

  it('refuses a tool that is not on the list', async () => {
    expect(await knock(await token({ azp: 'some-other-app' }))).toEqual({ status: 403, reason: 'client_not_allowed' });
    expect(sessions.size).toBe(0);
  });

  it('refuses a token without the permission, and an app-only token that carries a role', async () => {
    expect(await knock(await token({ scp: 'other.permission' }))).toEqual({ status: 403, reason: 'insufficient_scope' });
    expect(await knock(await token({ scp: undefined, roles: ['sales-manager'] }))).toEqual({ status: 403, reason: 'insufficient_scope' });
    expect(sessions.size).toBe(0);
  });

  it('refuses a token without the person\'s id, though it has a username and a sub', async () => {
    expect(await knock(await token({ oid: undefined }))).toEqual({ status: 401, reason: 'missing_subject_claim' });
  });

  it('refuses a person with no role', async () => {
    expect(await knock(await token({ roles: [] }))).toEqual({ status: 403, reason: 'no_grants' });
  });

  it('refuses no token at all', async () => {
    expect((await knock(null)).status).toBe(401);
  });
});

describe('a session that is already open', () => {
  beforeEach(() => start());

  it('follows the person\'s role when it changes, without a new session', async () => {
    const { client, use } = await connect(await token());
    expect((await read(client, 'brain/pricing/floor.md')).text).toContain('MARKERWORD');

    // The token is renewed. The person is now a rep, not a manager.
    use(await token({ roles: ['sales-rep'] }));
    const after = await read(client, 'brain/pricing/floor.md');
    expect(after.ok).toBe(false);
    expect(after.text).not.toContain('MARKERWORD');
    expect((await read(client, 'brain/playbooks/call.md')).ok).toBe(true);
    expect(sessions.size).toBe(1);

    // And back again: the session follows the token both ways.
    use(await token());
    expect((await read(client, 'brain/pricing/floor.md')).ok).toBe(true);
    await client.close();
  });

  it('stops working when the person loses every role', async () => {
    const { client, use } = await connect(await token());
    expect((await read(client, 'brain/playbooks/call.md')).ok).toBe(true);
    use(await token({ roles: [] }));
    await expect(read(client, 'brain/playbooks/call.md')).rejects.toThrow();
  });

  it('cannot be taken over with another person\'s token', async () => {
    const { client, use } = await connect(await token());
    use(await token({ oid: SAM, preferred_username: 'sam@example.com' }));
    await expect(read(client, 'brain/playbooks/call.md')).rejects.toThrow();
    expect([...sessions.values()][0].callerId).toBe(ALEX);
    expect([...sessions.values()][0].caller.scopes[0].path).toBe('brain/**');
  });

  it('takes the new name when the person is renamed, and keeps the id', async () => {
    const { client, use } = await connect(await token());
    use(await token({ preferred_username: 'alex.renamed@example.com' }));
    expect((await read(client, 'brain/playbooks/call.md')).ok).toBe(true);
    const session = [...sessions.values()][0];
    expect(session.callerId).toBe(ALEX);
    expect(session.caller.name).toBe('alex.renamed@example.com');
    expect(callerNameOf(db, ALEX)).toBe('alex.renamed@example.com');
    await client.close();
  });
});

describe('a person who has been blocked', () => {
  it('is refused at the door whatever their token says', async () => {
    await start([ALEX]);
    expect(await knock(await token())).toEqual({ status: 403, reason: 'blocked' });
    expect((await knock(await token({ oid: SAM, preferred_username: 'sam@example.com' }))).status).toBe(200);
  });
});
