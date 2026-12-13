// Copyright (c) 2026 Nullproof Studio. MIT License — see LICENSE
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { ResolvedAuthConfig, ResolvedOAuthProvider, ResolvedRbacConfig } from '../shared/types.js';
import { parseBearerToken } from './http-auth.js';
import { resolveScopes, type IdentityFacts } from './roles.js';
import type { AuthBackend, AuthOutcome, DiscoveryDocument } from './auth-backend.js';
import { assessJwsAlgorithm, RECOMMENDED_JWS_ALGORITHMS } from './jws-algorithms.js';
import { getLogger } from '../shared/logger.js';
import { isUsableCallerId } from '../shared/caller-names.js';

/**
 * JWS algorithm accepted when a provider sets no `algorithms`. Kept as a
 * string literal beside the jwtVerify call so CBOM tooling (cdxgen) records
 * it as the signature algorithm en-quire verifies with.
 */
export const DEFAULT_JWS_ALGORITHM = 'RS256';

/** Resolver from `jose` (or a test stub) that supplies the verification key. */
export type JwksResolver = JWTVerifyGetKey;

/** Sink for operator-facing warnings (defaults to the structured logger). */
export type AuthWarn = (message: string, meta: Record<string, unknown>) => void;

/** Coerce an OIDC claim into a string array (array, space-delimited, or scalar). */
function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') return value.split(/\s+/).filter(Boolean);
  return [];
}

/**
 * Is this code point unsafe in a name that is shown to people and written on
 * one line of history? Control characters (line breaks among them) could add
 * a line to a commit message. Direction overrides could reorder what a reader
 * sees. Invisible characters could make a name look blank, or make two
 * different names look the same. Written as numbers so that no invisible
 * character sits in this source file.
 */
function unsafeInName(cp: number): boolean {
  return cp <= 0x1f
    || (cp >= 0x7f && cp <= 0x9f)
    || cp === 0xad || cp === 0x034f || cp === 0x061c || cp === 0x180e
    || (cp >= 0x200b && cp <= 0x200f)
    || (cp >= 0x2028 && cp <= 0x202e)
    || (cp >= 0x2060 && cp <= 0x206f)
    || cp === 0x3164 || cp === 0xfeff || cp === 0xffa0
    || (cp >= 0xe0000 && cp <= 0xe01ef);
}

/** A display name fit to show and to write on one line of history. */
function cleanName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let kept = '';
  for (const ch of value.slice(0, 1000)) {
    kept += unsafeInName(ch.codePointAt(0)!) ? ' ' : ch;
  }
  const name = kept.replace(/\s+/g, ' ').trim();
  return name.length > 0 ? name.slice(0, 120) : undefined;
}

/**
 * Reduce a verified token payload to the identity facts the RBAC resolver
 * consumes, per a provider's claim mapping.
 *
 * The subject comes from the configured `subject_claim` and nowhere else. If
 * the token lacks that claim the result is null and the caller is refused:
 * falling back to another claim would let one person be known by two ids,
 * which defeats the no-self-approval rule without anyone noticing.
 */
export function extractIdentityFacts(
  payload: JWTPayload,
  provider: ResolvedOAuthProvider,
): IdentityFacts | null {
  const rawSubject = payload[provider.subject_claim];
  if (typeof rawSubject !== 'string' || rawSubject.trim().length === 0) return null;

  const facts: IdentityFacts = { subject: rawSubject };
  if (provider.display_claim) {
    const name = cleanName(payload[provider.display_claim]);
    if (name) facts.name = name;
  }
  if (provider.groups_claim) facts.groups = toStringArray(payload[provider.groups_claim]);
  if (provider.roles_claim) facts.roles = toStringArray(payload[provider.roles_claim]);
  if (provider.domain_claim && typeof payload[provider.domain_claim] === 'string') {
    facts.domain = payload[provider.domain_claim] as string;
  }
  return facts;
}

/**
 * The scopes a token carries. Microsoft Entra ID writes them to `scp`; the
 * OAuth access-token profile (RFC 9068) writes them to `scope`. Either may be
 * a space-delimited string or an array.
 */
export function tokenScopes(payload: JWTPayload): string[] {
  return [...new Set([...toStringArray(payload.scp), ...toStringArray(payload.scope)])];
}

/**
 * The client (app) a token was issued to: `azp` (OpenID Connect, Entra v2),
 * `appid` (Entra v1) or `client_id` (RFC 9068). Undefined when the token
 * names none.
 */
export function tokenClient(payload: JWTPayload): string | undefined {
  for (const claim of ['azp', 'appid', 'client_id']) {
    const value = payload[claim];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

const sameId = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Compute the RFC 9728 protected-resource-metadata path for a resource URL.
 * The well-known segment is prefixed and the resource's path (if any) is
 * appended, matching what MCP clients derive from the server URL:
 *   https://host/mcp → /.well-known/oauth-protected-resource/mcp
 *   https://host/    → /.well-known/oauth-protected-resource
 */
export function protectedResourceMetadataPath(resource: string): string {
  const url = new URL(resource);
  const suffix = url.pathname === '/' ? '' : url.pathname;
  return `/.well-known/oauth-protected-resource${suffix}`;
}

/**
 * OAuth 2.1 Resource Server backend. Validates incoming JWT access tokens
 * against one or more trusted providers (any may authenticate a request),
 * then maps the verified identity to scopes via the RBAC policy.
 */
export class OAuthExternalBackend implements AuthBackend {
  private readonly resolvers: Array<JwksResolver | undefined>;
  private readonly warn: AuthWarn;
  /** provider index + alg already warned about, so a weak algorithm is reported once, not per request. */
  private readonly warnedWeak = new Set<string>();

  constructor(
    private readonly auth: ResolvedAuthConfig,
    private readonly rbac: ResolvedRbacConfig | undefined,
    private readonly realm: string,
    opts?: {
      /** Test/override hook: supply the JWKS resolver per provider index. */
      jwksFor?: (provider: ResolvedOAuthProvider, index: number) => JwksResolver;
      /** Override the warning sink (tests). */
      warn?: AuthWarn;
    },
  ) {
    this.warn = opts?.warn ?? ((message, meta) => getLogger().warn(message, meta));
    this.resolvers = auth.providers.map((p, i) =>
      opts?.jwksFor ? opts.jwksFor(p, i) : undefined,
    );
  }

  /** Union of the providers' advertised scopes, in configuration order. */
  private scopes(): string[] {
    return [...new Set(this.auth.providers.flatMap((p) => p.scopes ?? []))];
  }

  challenge(): string {
    let value = `Bearer realm="${this.realm}"`;
    if (this.auth.resource) {
      const origin = new URL(this.auth.resource).origin;
      const metadataUrl = origin + protectedResourceMetadataPath(this.auth.resource);
      value += `, resource_metadata="${metadataUrl}"`;
    }
    const scopes = this.scopes();
    if (scopes.length > 0) value += `, scope="${scopes.join(' ')}"`;
    return value;
  }

  discovery(): DiscoveryDocument[] {
    if (!this.auth.resource) return [];
    const scopes = this.scopes();
    const body = {
      resource: this.auth.resource,
      authorization_servers: [...new Set(this.auth.providers.map((p) => p.issuer))],
      bearer_methods_supported: ['header'],
      resource_name: this.realm,
      ...(scopes.length > 0 ? { scopes_supported: scopes } : {}),
    };
    // Serve both the path-suffixed form (what clients derive from a resource
    // with a path) and the bare form, so discovery resolves either way.
    const docs: DiscoveryDocument[] = [
      { path: protectedResourceMetadataPath(this.auth.resource), body },
    ];
    if (!docs.some((d) => d.path === '/.well-known/oauth-protected-resource')) {
      docs.push({ path: '/.well-known/oauth-protected-resource', body });
    }
    return docs;
  }

  /** Lazily build (and cache) the JWKS resolver for a provider. */
  private resolverFor(provider: ResolvedOAuthProvider, index: number): JwksResolver {
    const existing = this.resolvers[index];
    if (existing) return existing;
    if (provider.jwks) {
      // Pinned keys: trust does not depend on the JWKS endpoint's TLS certificate.
      const pinned = createLocalJWKSet(provider.jwks);
      this.resolvers[index] = pinned;
      return pinned;
    }
    const jwksUri = provider.jwks_uri
      ?? `${provider.issuer.replace(/\/$/, '')}/.well-known/jwks.json`;
    const resolver = createRemoteJWKSet(new URL(jwksUri));
    this.resolvers[index] = resolver;
    return resolver;
  }

  async authenticate(authHeader: string | undefined): Promise<AuthOutcome> {
    if (authHeader === undefined) return { ok: false, status: 401, reason: 'missing' };
    const token = parseBearerToken(authHeader);
    if (token === null) return { ok: false, status: 401, reason: 'malformed' };

    for (let i = 0; i < this.auth.providers.length; i++) {
      const provider = this.auth.providers[i];
      let payload: JWTPayload;
      try {
        const resolver = this.resolverFor(provider, i);
        const result = await jwtVerify(token, resolver, {
          issuer: provider.issuer,
          audience: provider.audience,
          algorithms: provider.algorithms,
        });
        payload = result.payload;
        this.noteAlgorithm(provider, i, result.protectedHeader.alg);
      } catch {
        // Wrong issuer / bad signature / expired for this provider — the token
        // may belong to another configured provider, so try the next.
        continue;
      }

      // A valid signature for this provider settles which IdP minted the token;
      // we do not fall through to others after this point.
      const facts = extractIdentityFacts(payload, provider);
      const subject = facts?.subject;

      // Which app was the token issued to? The provider's own consent
      // settings are the first line; this list is the server's own. Without
      // it, any app that can obtain a token for our audience is accepted.
      const allowedClients = provider.allowed_clients ?? [];
      if (allowedClients.length > 0) {
        const client = tokenClient(payload);
        if (!client || !allowedClients.some((c) => sameId(c, client))) {
          this.warn('auth:client-refused', {
            issuer: provider.issuer, client: client ?? '(none)', caller: subject,
          });
          return { ok: false, status: 403, reason: 'client_not_allowed', subject };
        }
      }

      // Does the token carry the permission to use this server? A token
      // issued to an app with no person signed in carries no scope at all,
      // so this also refuses app-only tokens.
      const requiredScopes = provider.required_scopes ?? [];
      if (requiredScopes.length > 0) {
        const granted = tokenScopes(payload);
        const missing = requiredScopes.filter((s) => !granted.includes(s));
        if (missing.length > 0) {
          this.warn('auth:scope-refused', {
            issuer: provider.issuer, missing, client: tokenClient(payload) ?? '(none)', caller: subject,
          });
          return { ok: false, status: 403, reason: 'insufficient_scope', subject };
        }
      }

      if (!facts) {
        this.warn('auth:subject-missing', { issuer: provider.issuer, claim: provider.subject_claim });
        return { ok: false, status: 401, reason: 'missing_subject_claim' };
      }
      // The id becomes part of a branch name that is parsed later to learn
      // who proposed a change. An id that would be read back differently is
      // refused here, before it can propose anything.
      if (!isUsableCallerId(facts.subject)) {
        this.warn('auth:subject-unusable', { issuer: provider.issuer, claim: provider.subject_claim });
        return { ok: false, status: 401, reason: 'unusable_subject' };
      }

      const rbac = this.rbac ?? EMPTY_RBAC;
      if ((rbac.blocked_subjects ?? []).some((b) => sameId(b, facts.subject))) {
        this.warn('auth:blocked', { issuer: provider.issuer, caller: facts.subject });
        return { ok: false, status: 403, reason: 'blocked', subject: facts.subject };
      }

      const access = resolveScopes(facts, rbac);
      if (access.scopes.length === 0) {
        // Authenticated, but the RBAC policy grants nothing — a 403, distinct
        // from an authentication failure.
        return { ok: false, status: 403, reason: 'no_grants', subject: facts.subject, name: facts.name };
      }
      return {
        ok: true,
        caller: { id: facts.subject, scopes: access.scopes, ...(facts.name ? { name: facts.name } : {}) },
      };
    }

    return { ok: false, status: 401, reason: 'invalid_token' };
  }

  /**
   * Warn (once per provider and algorithm) when a token verified with an
   * algorithm now treated as weak. The token is still accepted: blocking would
   * lock out providers that cannot migrate yet.
   */
  private noteAlgorithm(provider: ResolvedOAuthProvider, index: number, alg: string): void {
    const assessment = assessJwsAlgorithm(alg);
    if (assessment.strength !== 'weak') return;
    const key = `${index}\u0000${alg}`;
    if (this.warnedWeak.has(key)) return;
    this.warnedWeak.add(key);
    this.warn(
      `Accepted a token signed with weak JWS algorithm ${alg} from "${provider.issuer}". `
        + `Forged tokens may be possible; move this provider to ${RECOMMENDED_JWS_ALGORITHMS}.`,
      { issuer: provider.issuer, alg, reason: assessment.reason },
    );
  }
}

const EMPTY_RBAC: ResolvedRbacConfig = {
  roles: {},
  local_groups: {},
  bindings: [],
  default_role: null,
};
