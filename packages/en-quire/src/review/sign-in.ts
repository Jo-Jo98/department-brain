// Copyright (c) 2026 Department Brain contributors. MIT License — see LICENSE
/**
 * Work-account sign-in for the review page (OpenID Connect authorization
 * code flow with PKCE). Works with Microsoft Entra ID and any other provider
 * that publishes a standard discovery document.
 *
 * What the signed-in person may do is decided by the same `rbac` policy that
 * decides it for agents: the ID token is validated by the core token
 * validator, and its roles or groups are mapped to scopes there. No token
 * validation is implemented in this file.
 *
 * Protections:
 *   - `state` ties the callback to a sign-in this server started, and is
 *     single-use with a ten-minute life.
 *   - A browser-bound cookie value must match the one stored with `state`,
 *     so a callback URL cannot be completed in a different browser.
 *   - PKCE: the code is useless without the verifier, which never leaves
 *     this server.
 *   - `nonce` ties the ID token to this sign-in.
 *   - The discovery document must name the configured issuer.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { OAuthExternalBackend, getLogger } from '@nullproof-studio/en-core';
import type { CallerIdentity, ResolvedRbacConfig, ResolvedReviewSignIn } from '@nullproof-studio/en-core';

const PENDING_TTL_MS = 10 * 60 * 1000;
const PENDING_MAX = 2000;
const FETCH_TIMEOUT_MS = 10_000;

interface Pending {
  nonce: string;
  verifier: string;
  binder: string;
  expires: number;
}

interface Discovery {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

export type SignInFailure =
  | 'expired'         // unknown, used or timed-out state
  | 'wrong_browser'   // callback arrived without the cookie set when sign-in started
  | 'provider_error'  // the provider could not be reached or misbehaved
  | 'token_error'     // the provider refused to exchange the code
  | 'invalid_token'   // the ID token failed validation
  | 'no_access';      // a real person, but the policy grants them nothing

export type SignInResult =
  | { ok: true; caller: CallerIdentity }
  // `subject` and `name` are set when the person was genuine but refused, so
  // the refusal can be logged against them. They are never shown on the page.
  | { ok: false; reason: SignInFailure; subject?: string; name?: string };

const b64url = (buf: Buffer): string => buf.toString('base64url');
const random = (bytes = 32): string => b64url(randomBytes(bytes));

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const isLocalHost = (u: URL): boolean => ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);

function requireSecureUrl(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`discovery document has no ${name}`);
  const u = new URL(value);
  if (u.protocol !== 'https:' && !isLocalHost(u)) throw new Error(`${name} is not https`);
  return value;
}

export class WorkAccountSignIn {
  private readonly pending = new Map<string, Pending>();
  private readonly secret: string | null;
  private discovery: Discovery | null = null;
  private validator: OAuthExternalBackend | null = null;

  constructor(
    private readonly cfg: ResolvedReviewSignIn,
    private readonly rbac: ResolvedRbacConfig | undefined,
  ) {
    this.secret = cfg.client_secret_env ? (process.env[cfg.client_secret_env] ?? null) : null;
  }

  private async discover(): Promise<Discovery> {
    if (this.discovery) return this.discovery;
    const url = `${this.cfg.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`discovery returned ${res.status}`);
    const doc = await res.json() as Record<string, unknown>;
    if (doc.issuer !== this.cfg.issuer) {
      throw new Error(`discovery names issuer "${String(doc.issuer)}", expected "${this.cfg.issuer}"`);
    }
    this.discovery = {
      authorization_endpoint: requireSecureUrl(doc.authorization_endpoint, 'authorization_endpoint'),
      token_endpoint: requireSecureUrl(doc.token_endpoint, 'token_endpoint'),
      jwks_uri: requireSecureUrl(doc.jwks_uri, 'jwks_uri'),
    };
    // The ID token is validated by the core validator: signature against the
    // provider's published keys, issuer, audience (our client id), expiry and
    // the algorithm allow-list. Roles and groups then go through `rbac`.
    this.validator = new OAuthExternalBackend(
      {
        mode: 'oauth-external',
        providers: [{
          issuer: this.cfg.issuer,
          audience: this.cfg.client_id,
          algorithms: this.cfg.algorithms,
          subject_claim: this.cfg.subject_claim,
          display_claim: this.cfg.display_claim,
          roles_claim: this.cfg.roles_claim,
          groups_claim: this.cfg.groups_claim,
          jwks_uri: this.discovery.jwks_uri,
          scopes: [],
        }],
      },
      this.rbac,
      'review',
    );
    return this.discovery;
  }

  private prune(now: number): void {
    for (const [state, p] of this.pending) {
      if (p.expires < now) this.pending.delete(state);
    }
    // Oldest first: a Map iterates in insertion order.
    while (this.pending.size >= PENDING_MAX) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }

  /** Begin a sign-in. Returns where to send the browser and the cookie value to set. */
  async start(): Promise<{ url: string; binder: string }> {
    const discovery = await this.discover();
    const now = Date.now();
    this.prune(now);
    const state = random();
    const entry: Pending = { nonce: random(), verifier: random(48), binder: random(), expires: now + PENDING_TTL_MS };
    this.pending.set(state, entry);

    const url = new URL(discovery.authorization_endpoint);
    url.searchParams.set('client_id', this.cfg.client_id);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('response_mode', 'query');
    url.searchParams.set('redirect_uri', this.cfg.redirect_uri);
    url.searchParams.set('scope', this.cfg.scopes.join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', entry.nonce);
    url.searchParams.set('code_challenge', b64url(createHash('sha256').update(entry.verifier).digest()));
    url.searchParams.set('code_challenge_method', 'S256');
    // Always offer the account picker, so a shared browser does not silently
    // sign the next person in as the last one.
    url.searchParams.set('prompt', 'select_account');
    return { url: url.toString(), binder: entry.binder };
  }

  /** Complete a sign-in from the callback's `state` and `code`, and the browser's cookie value. */
  async finish(params: { state: string; code: string; binder: string | undefined }): Promise<SignInResult> {
    const log = getLogger();
    const entry = this.pending.get(params.state);
    // Single use: whatever happens next, this state cannot be presented again.
    this.pending.delete(params.state);
    if (!entry || entry.expires < Date.now()) return { ok: false, reason: 'expired' };
    if (!params.binder || !safeEqual(params.binder, entry.binder)) return { ok: false, reason: 'wrong_browser' };

    let idToken: string;
    try {
      const discovery = await this.discover();
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: params.code,
        redirect_uri: this.cfg.redirect_uri,
        client_id: this.cfg.client_id,
        code_verifier: entry.verifier,
      });
      if (this.secret) body.set('client_secret', this.secret);
      const res = await fetch(discovery.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const json = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!res.ok || typeof json.id_token !== 'string') {
        // The provider's description helps the operator. It is logged, never shown.
        log.warn('review:sign-in-token-refused', {
          status: res.status,
          error: typeof json.error === 'string' ? json.error : undefined,
          description: typeof json.error_description === 'string' ? json.error_description.slice(0, 300) : undefined,
        });
        return { ok: false, reason: 'token_error' };
      }
      idToken = json.id_token;
    } catch (err) {
      log.warn('review:sign-in-provider-error', { error: String(err) });
      return { ok: false, reason: 'provider_error' };
    }

    const outcome = await this.validator!.authenticate(`Bearer ${idToken}`);
    if (!outcome.ok) {
      log.warn('review:sign-in-rejected', {
        reason: outcome.reason,
        ...(outcome.subject ? { caller: outcome.subject } : {}),
      });
      return {
        ok: false,
        reason: outcome.status === 403 ? 'no_access' : 'invalid_token',
        subject: outcome.subject,
        name: outcome.name,
      };
    }

    // The signature is verified above, so the payload can be read directly.
    let nonce: unknown;
    try {
      nonce = (JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf-8')) as Record<string, unknown>).nonce;
    } catch {
      nonce = undefined;
    }
    if (typeof nonce !== 'string' || !safeEqual(nonce, entry.nonce)) {
      log.warn('review:sign-in-nonce-mismatch', {});
      return { ok: false, reason: 'invalid_token' };
    }

    return { ok: true, caller: outcome.caller };
  }
}
