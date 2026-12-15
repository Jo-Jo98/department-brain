// Copyright (c) 2026 Nullproof Studio. MIT License — see LICENSE
import { readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ConfigSchema } from './schema.js';
import { ValidationError } from '../shared/errors.js';
import type { ResolvedConfig, ResolvedRoot, ResolvedOAuthProvider } from '../shared/types.js';
import { jwsAlgorithmWarnings, mlDsaRuntimeWarnings } from '../rbac/jws-algorithms.js';

/**
 * Warn on known stale / deprecated config keys before zod strips them.
 *
 * `search.fulltext` was a v0.2 toggle that never gated any code path —
 * FTS5 indexing is always on. The schema uses `passthrough` so existing
 * configs don't fail to load, but operators with `fulltext: false`
 * inherited from earlier versions need to know their toggle is a no-op
 * and the server is full-text-indexing regardless.
 */
function warnLegacyConfigKeys(parsed: unknown): void {
  if (!parsed || typeof parsed !== 'object') return;
  const search = (parsed as { search?: unknown }).search;
  if (search && typeof search === 'object' && 'fulltext' in search) {
    console.warn(
      'en-quire config: `search.fulltext` is deprecated and has no effect — '
        + 'FTS5 indexing is always on in v0.3+. Remove the key from your config '
        + 'to silence this warning.',
    );
  }
}

/**
 * Read a pinned JWKS (`jwks_file`) for an auth provider. Fails startup on an
 * unreadable or empty key set: a pinned provider with no usable keys could
 * never authenticate anyone, which is a misconfiguration worth failing on.
 */
function loadPinnedJwks(file: string, configDir: string, issuer: string): ResolvedOAuthProvider['jwks'] {
  const path = resolve(configDir, file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    throw new ValidationError(`auth provider "${issuer}": cannot read jwks_file ${path} as JSON`, err);
  }
  const keys = (parsed as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new ValidationError(
      `auth provider "${issuer}": jwks_file ${path} must be a JWKS with a non-empty "keys" array`,
    );
  }
  return { keys };
}

/**
 * Claims that name a person today but can change or be given to someone else.
 * Safe to show, unsafe to decide with.
 */
const MUTABLE_SUBJECT_CLAIMS = new Set(['preferred_username', 'email', 'upn', 'unique_name', 'name', 'nickname']);

/**
 * The tenant of a Microsoft Entra ID issuer, or null when the issuer is not
 * Entra. Entra writes one tenant's issuer in several forms: the v2 form
 * (login.microsoftonline.com/<tenant>/v2.0), the v1 form that access tokens
 * carry by default (sts.windows.net/<tenant>/), the national clouds and
 * External ID (<name>.ciamlogin.com/<tenant>/v2.0). The tenant is the first
 * path segment in all of them.
 */
function entraTenant(issuer: string): string | null {
  try {
    const url = new URL(issuer);
    const host = url.hostname.toLowerCase();
    const entra = /(^|\.)microsoftonline\.(com|us|cn)$/.test(host)
      || host === 'sts.windows.net'
      || /(^|\.)chinacloudapi\.cn$/.test(host)
      || /(^|\.)ciamlogin\.com$/.test(host);
    if (!entra) return null;
    return (url.pathname.split('/').filter(Boolean)[0] ?? '').toLowerCase();
  } catch {
    return null;
  }
}

const isEntraIssuer = (issuer: string): boolean => entraTenant(issuer) !== null;

/**
 * Do two issuers name the same sign-in service? The same address does, with
 * or without a trailing slash. So do two Entra issuers for one tenant, however
 * each is written: comparing the strings alone would miss a tool door on the
 * v1 form and a page on the v2 form, which are the same people.
 */
function sameSignInService(a: string, b: string): boolean {
  if (a.replace(/\/+$/, '').toLowerCase() === b.replace(/\/+$/, '').toLowerCase()) return true;
  const ta = entraTenant(a);
  const tb = entraTenant(b);
  return ta !== null && ta !== '' && ta === tb;
}

/** A warning when the claim that identifies callers is one that can change. */
function subjectClaimWarning(where: string, issuer: string, claim: string): string | null {
  if (!MUTABLE_SUBJECT_CLAIMS.has(claim)) return null;
  const better = isEntraIssuer(issuer) ? 'For Microsoft Entra ID use "oid".' : 'Use a stable identifier such as "sub".';
  return `en-quire config: ${where} identifies callers by "${claim}", which can change or be reassigned. `
    + `It decides who may approve and is written to history. ${better} `
    + `Show the name with display_claim instead.`;
}

/**
 * Load and validate configuration from a YAML file.
 * Applies defaults for missing optional fields.
 */
export function loadConfig(configPath: string): ResolvedConfig {
  const absolutePath = resolve(configPath);
  const configDir = dirname(absolutePath);

  let raw: string;
  try {
    raw = readFileSync(absolutePath, 'utf-8');
  } catch (err) {
    throw new ValidationError(
      `Cannot read config file: ${absolutePath}`,
      err,
    );
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    throw new ValidationError(
      `Invalid YAML in config file: ${absolutePath}`,
      err,
    );
  }

  // Surface deprecated / no-op config keys before zod strips them. The
  // loader runs before the structured logger is initialised, so warnings
  // go to stderr via console.warn — operators see them at startup
  // alongside other Node messages, and CI captures them in the same
  // stream. Failing startup over a stale key would break upgrades; a
  // visible warning gives operators time to clean up.
  warnLegacyConfigKeys(parsed);

  const result = ConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new ValidationError(
      `Invalid configuration: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      result.error.issues,
    );
  }

  const validated = result.data;

  // HTTP transport requires every caller to have a Bearer `key` — the
  // auto-select fallback in resolver.ts is stdio-only, so an HTTP request
  // without a recognisable token is indistinguishable from any other. Fail
  // loudly at startup rather than at the first 401.
  if (validated.transport === 'streamable-http') {
    const missing = Object.entries(validated.callers)
      .filter(([, caller]) => !caller.key)
      .map(([id]) => id);
    if (missing.length > 0) {
      throw new ValidationError(
        `HTTP transport requires every caller to have a Bearer 'key'. ` +
        `Missing keys for caller(s): ${missing.join(', ')}.`,
      );
    }

    // Minimum key strength — reject obvious test/placeholder values that
    // would otherwise pass the "non-empty string" check. 32 chars isn't a
    // cryptographic guarantee, but it rules out "x", "secret", "changeme"
    // and the like, which is the class of misconfiguration this catches.
    const MIN_KEY_LENGTH = 32;
    const tooShort = Object.entries(validated.callers)
      .filter(([, caller]) => caller.key && caller.key.length < MIN_KEY_LENGTH)
      .map(([id, caller]) => `${id} (${caller.key?.length ?? 0} chars)`);
    if (tooShort.length > 0) {
      throw new ValidationError(
        `HTTP transport requires caller keys to be at least ${MIN_KEY_LENGTH} characters. ` +
        `Weak keys: ${tooShort.join(', ')}. Use crypto.randomBytes(24).toString('base64') ` +
        `or similar to generate tokens.`,
      );
    }

    // Reject obvious placeholder values even if they meet the length bar —
    // padding "changeme" to 32 chars is a user error, not a legitimate key.
    const placeholderPatterns = [
      /^change[_-]?me/i,
      /^placeholder/i,
      /^test[_-]?token/i,
      /^secret$/i,
      /^token$/i,
      /^(.)\1+$/, // all the same character
    ];
    const placeholder = Object.entries(validated.callers)
      .filter(([, caller]) => caller.key && placeholderPatterns.some((p) => p.test(caller.key!)))
      .map(([id]) => id);
    if (placeholder.length > 0) {
      throw new ValidationError(
        `HTTP transport: caller key(s) look like placeholder values: ${placeholder.join(', ')}. ` +
        `Generate real tokens before enabling HTTP transport.`,
      );
    }
  }

  // RBAC cross-reference validation. The schema enforces per-binding shape
  // (exactly one selector, at least one role); here we check references
  // across the whole policy — bindings/default_role must name defined roles,
  // and local_group selectors must name defined local_groups. A dangling
  // reference is a silent authorisation hole (the binding never grants
  // anything, or grants nothing because the role is empty), so fail loudly.
  {
    const roleNames = new Set(Object.keys(validated.rbac.roles));
    const localGroupNames = new Set(Object.keys(validated.rbac.local_groups));
    for (const [i, binding] of validated.rbac.bindings.entries()) {
      for (const role of binding.roles) {
        if (!roleNames.has(role)) {
          throw new ValidationError(
            `rbac.bindings[${i}] references unknown role "${role}". ` +
            `Defined roles: ${[...roleNames].join(', ') || '(none)'}.`,
          );
        }
      }
      if (binding.local_group !== undefined && !localGroupNames.has(binding.local_group)) {
        throw new ValidationError(
          `rbac.bindings[${i}] references undefined local_group "${binding.local_group}". ` +
          `Defined local_groups: ${[...localGroupNames].join(', ') || '(none)'}.`,
        );
      }
    }
    if (validated.rbac.default_role !== null && !roleNames.has(validated.rbac.default_role)) {
      throw new ValidationError(
        `rbac.default_role "${validated.rbac.default_role}" is not a defined role. ` +
        `Defined roles: ${[...roleNames].join(', ') || '(none)'}.`,
      );
    }
  }

  // oauth-external requires a resource identifier (the expected `aud`, also
  // advertised in protected-resource metadata) and at least one trusted
  // provider — without both, no request could ever authenticate, which is a
  // misconfiguration worth failing loudly on.
  if (validated.auth.mode === 'oauth-external') {
    if (!validated.auth.resource) {
      throw new ValidationError(
        `auth.mode "oauth-external" requires "auth.resource" — the canonical URL of ` +
        `this server, used as the expected token audience and advertised in discovery.`,
      );
    }
    if (validated.auth.providers.length === 0) {
      throw new ValidationError(
        `auth.mode "oauth-external" requires at least one entry in "auth.providers".`,
      );
    }
    for (const p of validated.auth.providers) {
      if (p.jwks_file && p.jwks_uri) {
        throw new ValidationError(
          `auth provider "${p.issuer}": set either jwks_file (pinned keys) or jwks_uri, not both.`,
        );
      }
    }
    // Warn, don't block: weak algorithms stay accepted so identity providers
    // that cannot migrate yet keep working, but operators are told loudly.
    for (const warning of [
      ...jwsAlgorithmWarnings(validated.auth.providers),
      ...mlDsaRuntimeWarnings(validated.auth.providers),
    ]) {
      console.warn(warning);
    }
    for (const p of validated.auth.providers) {
      const claimWarning = subjectClaimWarning(`auth provider "${p.issuer}"`, p.issuer, p.subject_claim);
      if (claimWarning) console.warn(claimWarning);
      // Without these two lists the server accepts a token issued to ANY app
      // for this audience, including one issued with no person signed in.
      if (p.allowed_clients.length === 0 || p.required_scopes.length === 0) {
        const missing = [
          ...(p.allowed_clients.length === 0 ? ['allowed_clients'] : []),
          ...(p.required_scopes.length === 0 ? ['required_scopes'] : []),
        ].join(' and ');
        console.warn(
          `en-quire config: auth provider "${p.issuer}" sets no ${missing}. The server will accept a `
            + `token issued to any app for this audience. List the apps and scopes you allow.`,
        );
      }
    }
  }

  // Resolve document roots
  const document_roots: Record<string, ResolvedRoot> = {};
  for (const [name, root] of Object.entries(validated.document_roots)) {
    document_roots[name] = {
      name,
      path: resolve(configDir, root.path),
      description: root.description,
      git: {
        enabled: root.git.enabled,
        auto_commit: root.git.auto_commit,
        remote: root.git.remote,
        pr_hook: root.git.pr_hook,
        pr_hook_secret: root.git.pr_hook_secret,
        default_branch: root.git.default_branch,
        push_proposals: root.git.push_proposals,
      },
    };
  }

  // Review page. It needs the HTTP transport and a way to sign in. The only
  // sign-in available so far is the test login, which accepts a caller key
  // in a browser form, so it is refused anywhere but loopback.
  if (validated.review.enabled) {
    if (validated.transport !== 'streamable-http') {
      throw new ValidationError(
        `review.enabled requires transport: streamable-http (the review page is served over HTTP).`,
      );
    }
    const signIn = validated.review.sign_in;
    if (!validated.review.test_login && !signIn) {
      throw new ValidationError(
        `review.enabled needs a sign-in method: set review.sign_in (work-account sign-in) or, ` +
        `for local testing on loopback only, review.test_login: true.`,
      );
    }
    if (validated.review.test_login && signIn) {
      throw new ValidationError(
        `review.test_login and review.sign_in cannot both be set. The test login accepts a caller key, ` +
        `which would let an agent holding that key sign in beside the real sign-in.`,
      );
    }
    if (validated.review.test_login) {
      const loopback = ['127.0.0.1', '::1', 'localhost'].includes(validated.listen_host);
      if (!loopback || validated.auth.mode !== 'bearer') {
        throw new ValidationError(
          `review.test_login is for local testing only: it requires listen_host to be loopback ` +
          `(127.0.0.1, ::1 or localhost) and auth.mode: bearer. ` +
          `Got listen_host "${validated.listen_host}", auth.mode "${validated.auth.mode}".`,
        );
      }
    }
    if (signIn) {
      let issuer: URL;
      let redirect: URL;
      try {
        issuer = new URL(signIn.issuer);
        redirect = new URL(signIn.redirect_uri);
      } catch {
        throw new ValidationError(`review.sign_in.issuer and review.sign_in.redirect_uri must be full URLs.`);
      }
      const isLocal = (u: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
      if (issuer.protocol !== 'https:' && !isLocal(issuer)) {
        throw new ValidationError(`review.sign_in.issuer must use https. Got "${signIn.issuer}".`);
      }
      if (redirect.protocol !== 'https:' && !isLocal(redirect)) {
        throw new ValidationError(
          `review.sign_in.redirect_uri must use https, except on localhost. Got "${signIn.redirect_uri}".`,
        );
      }
      if (redirect.pathname !== '/review/callback') {
        throw new ValidationError(
          `review.sign_in.redirect_uri must end in /review/callback. Got "${signIn.redirect_uri}".`,
        );
      }
      if (!signIn.scopes.includes('openid')) {
        throw new ValidationError(`review.sign_in.scopes must include "openid".`);
      }
      // The secret is read from the environment when the page starts. Only its
      // presence is checked here, and only the variable's name is ever printed.
      if (signIn.client_secret_env && !process.env[signIn.client_secret_env]) {
        throw new ValidationError(
          `review.sign_in.client_secret_env names the environment variable "${signIn.client_secret_env}", ` +
          `but it is not set.`,
        );
      }
      const claimWarning = subjectClaimWarning('review.sign_in', signIn.issuer, signIn.subject_claim);
      if (claimWarning) console.warn(claimWarning);

      // People on the page and agents at the tool door must be known by the
      // same id. If they are not, one person is two callers, and the
      // no-self-approval rule cannot see that they approved their own change.
      if (validated.auth.mode === 'oauth-external') {
        const samePeople = validated.auth.providers.filter((p) => sameSignInService(p.issuer, signIn.issuer));
        for (const p of samePeople) {
          if (p.subject_claim !== signIn.subject_claim) {
            throw new ValidationError(
              `review.sign_in.subject_claim is "${signIn.subject_claim}" but the auth provider "${p.issuer}", ` +
              `which is the same sign-in service, uses "${p.subject_claim}". Both must name the same claim, or ` +
              `one person is known by two ids and could approve their own change.`,
            );
          }
          // Entra's "sub" is different for each app, so the page and an AI
          // tool would see two values for one person. "oid" is the same.
          if (isEntraIssuer(signIn.issuer) && signIn.subject_claim !== 'oid') {
            throw new ValidationError(
              `With Microsoft Entra ID, set subject_claim: oid on both review.sign_in and the auth provider. ` +
              `Got "${signIn.subject_claim}". Entra's "sub" differs between apps and a username can change, so ` +
              `neither identifies one person at both doors. Show the name with display_claim.`,
            );
          }
        }
        if (samePeople.length === 0) {
          // Nothing here can tell whether the two services describe the same
          // people. Say so loudly rather than load in silence.
          console.warn(
            `en-quire config: review.sign_in uses "${signIn.issuer}", and no auth provider uses the same sign-in ` +
            `service. A person on the review page and the same person's agent will be known by different ids, ` +
            `so the rule against approving your own change cannot connect them. Use one sign-in service for both.`,
          );
        }
      } else {
        console.warn(
          `en-quire config: review.sign_in is set while agents use fixed keys (auth.mode: bearer). A person on ` +
          `the review page and the key their agent holds are different ids, so the rule against approving your ` +
          `own change cannot connect them. For real use, set auth.mode: oauth-external with the same sign-in service.`,
        );
      }
    }
    if (validated.review.session_max_minutes < validated.review.session_minutes) {
      throw new ValidationError(
        `review.session_max_minutes (${validated.review.session_max_minutes}) must not be less than ` +
        `review.session_minutes (${validated.review.session_minutes}).`,
      );
    }
  }
  // Without the tools and without the page, nobody could decide a proposal.
  if (!validated.approval.agents_can_approve && !validated.review.enabled) {
    throw new ValidationError(
      `approval.agents_can_approve: false removes the approve and reject tools, so review.enabled ` +
      `must be true. Otherwise no proposal could ever be approved.`,
    );
  }

  // Resolve database path (defaults to .enquire.db next to config file)
  const database = validated.database
    ? resolve(configDir, validated.database)
    : join(configDir, '.enquire.db');

  return {
    document_roots,
    database,
    transport: validated.transport,
    port: validated.port,
    listen_host: validated.listen_host,
    search: {
      sync_on_start: validated.search.sync_on_start,
      batch_size: validated.search.batch_size,
      refresh_on_search: validated.search.refresh_on_search,
      rescan_interval_ms: validated.search.rescan_interval_ms,
      semantic: {
        enabled: validated.search.semantic.enabled,
        endpoint: validated.search.semantic.endpoint,
        model: validated.search.semantic.model,
        dimensions: validated.search.semantic.dimensions,
        api_key: validated.search.semantic.api_key,
        api_key_env: validated.search.semantic.api_key_env,
      },
    },
    logging: {
      level: validated.logging.level,
      dir: validated.logging.dir ? resolve(configDir, validated.logging.dir) : null,
      keep_days: validated.logging.keep_days,
      readable_by: validated.logging.readable_by,
    },
    callers: validated.callers,
    require_read_before_write: validated.require_read_before_write,
    approval: {
      allow_self_approval: validated.approval.allow_self_approval,
      agents_can_approve: validated.approval.agents_can_approve,
    },
    review: {
      enabled: validated.review.enabled,
      test_login: validated.review.test_login,
      session_minutes: validated.review.session_minutes,
      session_max_minutes: validated.review.session_max_minutes,
      folder_file: validated.review.folder_file,
      sign_in: validated.review.sign_in,
    },
    rbac: {
      roles: validated.rbac.roles,
      local_groups: validated.rbac.local_groups,
      bindings: validated.rbac.bindings,
      default_role: validated.rbac.default_role,
      blocked_subjects: validated.rbac.blocked_subjects,
    },
    auth: {
      mode: validated.auth.mode,
      resource: validated.auth.resource,
      providers: validated.auth.providers.map((p) => ({
        issuer: p.issuer,
        jwks_uri: p.jwks_uri,
        ...(p.jwks_file ? { jwks: loadPinnedJwks(p.jwks_file, configDir, p.issuer) } : {}),
        audience: p.audience,
        algorithms: p.algorithms,
        subject_claim: p.subject_claim,
        display_claim: p.display_claim,
        groups_claim: p.groups_claim,
        roles_claim: p.roles_claim,
        domain_claim: p.domain_claim,
        scopes: p.scopes,
        required_scopes: p.required_scopes,
        allowed_clients: p.allowed_clients,
      })),
    },
    citation: {
      enabled: validated.citation.enabled,
      section_heading: validated.citation.section_heading,
      section_position: validated.citation.section_position,
      web_appends_propose: validated.citation.web_appends_propose,
      obsidian_block_ids: validated.citation.obsidian_block_ids,
      fetch: {
        https_only: validated.citation.fetch.https_only,
        http_allowlist: validated.citation.fetch.http_allowlist,
        block_private_ranges: validated.citation.fetch.block_private_ranges,
        allowed_content_types: validated.citation.fetch.allowed_content_types,
        timeout_ms: validated.citation.fetch.timeout_ms,
        max_bytes: validated.citation.fetch.max_bytes,
        max_redirects: validated.citation.fetch.max_redirects,
        decompression_factor: validated.citation.fetch.decompression_factor,
        strip_query: validated.citation.fetch.strip_query,
        strip_fragment: validated.citation.fetch.strip_fragment,
        allow_userinfo: validated.citation.fetch.allow_userinfo,
        max_path_chars: validated.citation.fetch.max_path_chars,
        max_host_chars: validated.citation.fetch.max_host_chars,
        secret_pattern_reject: validated.citation.fetch.secret_pattern_reject,
      },
      rate_limit: {
        external_per_minute: validated.citation.rate_limit.external_per_minute,
      },
    },
  };
}
