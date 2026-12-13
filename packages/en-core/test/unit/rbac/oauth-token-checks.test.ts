// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
//
// What the token validator refuses beyond a bad signature, issuer or audience:
// a token issued to an app that is not on the allowed list, a token without
// the required scope (which includes every app-only token), a token without
// the claim that identifies the person, and a person who has been blocked.
import { describe, it, expect, beforeAll } from 'vitest';
import { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet, type JWK } from 'jose';
import { OAuthExternalBackend, extractIdentityFacts, tokenClient, tokenScopes } from '@nullproof-studio/en-core';
import type { ResolvedAuthConfig, ResolvedOAuthProvider, ResolvedRbacConfig } from '@nullproof-studio/en-core';

const ISSUER = 'https://login.example.com/tenant/v2.0';
const AUDIENCE = 'brain-app';
const TOOL = 'registered-tool';
const ALEX = '11111111-0000-4000-8000-111111111111';

let privateKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey as CryptoKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), alg: 'RS256', use: 'sig', kid: 'k1' };
});

// An Entra-shaped provider with every check switched on.
function provider(partial: Partial<ResolvedOAuthProvider> = {}): ResolvedOAuthProvider {
  return {
    issuer: ISSUER,
    audience: AUDIENCE,
    algorithms: ['RS256'],
    subject_claim: 'oid',
    display_claim: 'preferred_username',
    roles_claim: 'roles',
    required_scopes: ['brain.access'],
    allowed_clients: [TOOL],
    ...partial,
  };
}

const RBAC: ResolvedRbacConfig = {
  roles: { manager: [{ path: 'brain/sales/**', permissions: ['read', 'search', 'propose', 'approve'] }] },
  local_groups: {},
  bindings: [{ idp_role: 'sales-manager', roles: ['manager'] }],
  default_role: null,
};

function backend(p: Partial<ResolvedOAuthProvider> = {}, rbac: ResolvedRbacConfig = RBAC) {
  const warnings: Array<{ message: string; meta: Record<string, unknown> }> = [];
  const auth: ResolvedAuthConfig = { mode: 'oauth-external', resource: 'http://localhost/mcp', providers: [provider(p)] };
  const b = new OAuthExternalBackend(auth, rbac, 'test', {
    jwksFor: () => createLocalJWKSet({ keys: [publicJwk] }),
    warn: (message, meta) => { warnings.push({ message, meta }); },
  });
  return { b, warnings };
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
    .setIssuedAt().setIssuer(ISSUER).setAudience(AUDIENCE).setExpirationTime('1h')
    .sign(privateKey);
}

const auth = async (b: OAuthExternalBackend, change: Record<string, unknown> = {}) => b.authenticate(`Bearer ${await token(change)}`);

describe('reading the client and the scopes out of a token', () => {
  it('finds the client under any of the three claim names', () => {
    expect(tokenClient({ azp: 'a' })).toBe('a');
    expect(tokenClient({ appid: 'b' })).toBe('b');
    expect(tokenClient({ client_id: 'c' })).toBe('c');
    expect(tokenClient({ azp: 'a', appid: 'b' })).toBe('a');
    expect(tokenClient({})).toBeUndefined();
    expect(tokenClient({ azp: '' })).toBeUndefined();
  });

  it('reads scopes from scp or scope, as a string or a list', () => {
    expect(tokenScopes({ scp: 'brain.access other' })).toEqual(['brain.access', 'other']);
    expect(tokenScopes({ scope: 'a b' })).toEqual(['a', 'b']);
    expect(tokenScopes({ scp: ['a'], scope: 'a b' })).toEqual(['a', 'b']);
    expect(tokenScopes({})).toEqual([]);
  });
});

describe('who the person is', () => {
  it('uses the configured claim as the id and the display claim as the name', async () => {
    const { b } = backend();
    const out = await auth(b);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.caller.id).toBe(ALEX);
      expect(out.caller.name).toBe('alex@example.com');
    }
  });

  it('refuses a token without the id claim, and does not fall back to sub or a username', async () => {
    const { b, warnings } = backend();
    const out = await auth(b, { oid: undefined });
    expect(out).toMatchObject({ ok: false, status: 401, reason: 'missing_subject_claim' });
    expect(warnings.map((w) => w.message)).toContain('auth:subject-missing');
    expect(extractIdentityFacts({ sub: 'x', preferred_username: 'y' }, provider())).toBeNull();
    expect(extractIdentityFacts({ oid: '   ' }, provider())).toBeNull();
  });

  it('signs the person in with no name when the display claim is absent', async () => {
    const { b } = backend();
    const out = await auth(b, { preferred_username: undefined });
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.caller.name).toBeUndefined();
  });

  it('keeps the same id when the username changes', async () => {
    const { b } = backend();
    const before = await auth(b);
    const after = await auth(b, { preferred_username: 'alex.renamed@example.com' });
    expect(before.ok && after.ok && before.caller.id === after.caller.id).toBe(true);
    if (after.ok) expect(after.caller.name).toBe('alex.renamed@example.com');
  });

  it('strips line breaks, direction overrides and invisible characters from a name', () => {
    // Built from code points so that no invisible character sits in this file.
    const override = String.fromCodePoint(0x202e);
    const zeroWidth = String.fromCodePoint(0x200b);
    const facts = extractIdentityFacts(
      { oid: ALEX, preferred_username: `Alex\nApproved-by: the-boss${override}${zeroWidth}` },
      provider(),
    );
    // One line, so it cannot add a line of its own to the record of an approval.
    expect(facts?.name).toBe('Alex Approved-by: the-boss');
    expect([...(facts?.name ?? '')].every((ch) => ch.codePointAt(0)! >= 0x20 && ch.codePointAt(0)! < 0x7f)).toBe(true);
  });

  it('gives no name when the display claim holds only invisible characters', () => {
    const blank = String.fromCodePoint(0x200b, 0x200d, 0x061c, 0xfeff);
    expect(extractIdentityFacts({ oid: ALEX, preferred_username: blank }, provider())?.name).toBeUndefined();
  });

  it('refuses an id that would be read back differently from a branch name', async () => {
    const { b, warnings } = backend();
    for (const bad of ['ext/alex', 'alex smith', 'alex\nCaller: boss', '../alex', '-alex', 'a'.repeat(129)]) {
      expect(await auth(b, { oid: bad })).toMatchObject({ ok: false, status: 401, reason: 'unusable_subject' });
    }
    expect(warnings.some((w) => w.message === 'auth:subject-unusable')).toBe(true);
    // Ordinary ids of every usual kind are fine.
    for (const good of [ALEX, 'alex@example.com', 'alex.smith+dept@example.co.uk', 'u_123', 'AbC-123=']) {
      expect((await auth(b, { oid: good })).ok).toBe(true);
    }
  });

  it('never matches a role binding on the name', async () => {
    const rbac: ResolvedRbacConfig = { ...RBAC, bindings: [{ user: 'alex@example.com', roles: ['manager'] }] };
    const { b } = backend({}, rbac);
    // The binding names a username. The id is the object id, so nothing matches.
    expect(await auth(b)).toMatchObject({ ok: false, status: 403, reason: 'no_grants' });
  });
});

describe('which app the token was issued to', () => {
  it('lets in a token issued to an app on the list, whatever the capitals', async () => {
    const { b } = backend({ allowed_clients: [TOOL.toUpperCase()] });
    expect((await auth(b)).ok).toBe(true);
  });

  it('refuses a token issued to another app, and says who in the warning', async () => {
    const { b, warnings } = backend();
    const out = await auth(b, { azp: 'some-other-app' });
    expect(out).toMatchObject({ ok: false, status: 403, reason: 'client_not_allowed', subject: ALEX });
    expect(warnings[0]).toMatchObject({ message: 'auth:client-refused', meta: { client: 'some-other-app', caller: ALEX } });
  });

  it('refuses a token that names no app at all', async () => {
    const { b } = backend();
    expect(await auth(b, { azp: undefined })).toMatchObject({ ok: false, status: 403, reason: 'client_not_allowed' });
  });

  it('reads the app from appid, the older Entra claim', async () => {
    const { b } = backend();
    expect((await auth(b, { azp: undefined, appid: TOOL })).ok).toBe(true);
  });

  it('accepts any app when no list is set, as before', async () => {
    const { b } = backend({ allowed_clients: [] });
    expect((await auth(b, { azp: 'anything' })).ok).toBe(true);
  });
});

describe('which permission the token carries', () => {
  it('refuses a token with a different scope', async () => {
    const { b, warnings } = backend();
    const out = await auth(b, { scp: 'some.other.permission' });
    expect(out).toMatchObject({ ok: false, status: 403, reason: 'insufficient_scope', subject: ALEX });
    expect(warnings[0]).toMatchObject({ message: 'auth:scope-refused', meta: { missing: ['brain.access'] } });
  });

  it('refuses a token with no scope', async () => {
    const { b } = backend();
    expect(await auth(b, { scp: undefined })).toMatchObject({ ok: false, status: 403, reason: 'insufficient_scope' });
  });

  it('accepts the scope among others, and under the standard claim name', async () => {
    const { b } = backend();
    expect((await auth(b, { scp: 'openid brain.access profile' })).ok).toBe(true);
    expect((await auth(b, { scp: undefined, scope: 'brain.access' })).ok).toBe(true);
  });

  it('refuses an app-only token even when it carries a role', async () => {
    // What an app gets with its own credentials and no person signed in: no
    // scope, the app as its own subject, and any application roles it holds.
    const { b } = backend();
    const out = await auth(b, { scp: undefined, preferred_username: undefined, idtyp: 'app', roles: ['sales-manager'] });
    expect(out).toMatchObject({ ok: false, status: 403, reason: 'insufficient_scope' });
  });

  it('refuses the same app-only token when it comes from an app that is not on the list', async () => {
    const { b } = backend();
    const out = await auth(b, { scp: undefined, azp: 'daemon-app', roles: ['sales-manager'] });
    expect(out).toMatchObject({ ok: false, status: 403, reason: 'client_not_allowed' });
  });
});

describe('a person who has been blocked', () => {
  const blocked: ResolvedRbacConfig = { ...RBAC, blocked_subjects: [ALEX.toUpperCase()] };

  it('is refused whatever the token says, with their id in the warning', async () => {
    const { b, warnings } = backend({}, blocked);
    expect(await auth(b)).toMatchObject({ ok: false, status: 403, reason: 'blocked', subject: ALEX });
    expect(warnings[0]).toMatchObject({ message: 'auth:blocked', meta: { caller: ALEX } });
  });

  it('does not affect anyone else', async () => {
    const { b } = backend({}, blocked);
    expect((await auth(b, { oid: '22222222-0000-4000-8000-222222222222' })).ok).toBe(true);
  });
});

describe('a genuine person with no role', () => {
  it('is refused, and the refusal carries who they are for the log', async () => {
    const { b } = backend();
    expect(await auth(b, { roles: [] })).toMatchObject({
      ok: false, status: 403, reason: 'no_grants', subject: ALEX, name: 'alex@example.com',
    });
  });
});
