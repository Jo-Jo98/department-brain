// Copyright (c) 2026 Nullproof Studio. MIT License — see LICENSE
import { z } from 'zod';
import { DEFAULT_JWS_ALGORITHM } from '../rbac/oauth-external.js';

// `admin` and `exec` were reserved in earlier drafts. `admin` never gated any
// tool handler; `exec` gated the `doc_exec` command escape hatch, which was
// removed as a security risk. An ungated permission in the enum is a footgun
// (operators grant it expecting a capability, nothing happens), so neither
// remains.
const PermissionSchema = z.enum([
  'read', 'write', 'propose', 'approve', 'search',
  // Citation permissions. cite ⇒ local + en-quire managed sources; cite_web
  // ⇒ additionally required for https?:// (network egress is gated
  // independently so a deployer can grant local-only citation).
  'cite', 'cite_web',
]);

const CallerScopeSchema = z.object({
  path: z.string(),
  permissions: z.array(PermissionSchema),
});

const CallerConfigSchema = z.object({
  key: z.string().optional(),
  scopes: z.array(CallerScopeSchema),
});

// Role-based access policy. A binding carries exactly one selector
// (user | domain | idp_group | idp_role | local_group) plus the roles it
// grants. The single-selector rule is enforced here; cross-references
// (roles/local_groups/default_role must exist) are validated in the loader
// where the whole policy is in hand.
const SELECTOR_KEYS = ['user', 'domain', 'idp_group', 'idp_role', 'local_group'] as const;

const RoleBindingSchema = z.object({
  user: z.string().optional(),
  domain: z.string().optional(),
  idp_group: z.string().optional(),
  idp_role: z.string().optional(),
  local_group: z.string().optional(),
  roles: z.array(z.string()).min(1),
}).refine(
  (b) => SELECTOR_KEYS.filter((k) => b[k] !== undefined).length === 1,
  { message: 'each binding must set exactly one selector (user | domain | idp_group | idp_role | local_group)' },
);

// OAuth provider trusted for token validation under `auth.mode: oauth-external`.
// `audience` is the exact `aud` value this provider mints for THIS server — it
// is what stops a token minted for another service being replayed here. It is
// usually `auth.resource`, but not always: Entra ID v2 tokens carry the API
// app's client id (a GUID). `scopes` are advertised to clients (challenge +
// scopes_supported); IdPs that bind the audience from the requested scope
// (Keycloak, Entra) need them or clients obtain tokens without our audience.
// `subject_claim` selects the identity; the optional *_claim fields select
// group/role/domain facts when the IdP supplies them (corporate directories
// do; consumer Google does not).
const OAuthProviderSchema = z.object({
  issuer: z.string(),
  jwks_uri: z.string().optional(), // derived from issuer's discovery doc when omitted
  // Pinned JWKS (path, relative to the config file). Mutually exclusive with
  // jwks_uri; removes the dependency on the JWKS endpoint's TLS certificate.
  jwks_file: z.string().optional(),
  audience: z.string(),
  algorithms: z.array(z.string()).default([DEFAULT_JWS_ALGORITHM]),
  subject_claim: z.string().default('sub'),
  // Claim shown as the caller's name beside the id. Display only.
  display_claim: z.string().optional(),
  groups_claim: z.string().optional(),
  roles_claim: z.string().optional(),
  domain_claim: z.string().optional(), // e.g. Google Workspace "hd"
  scopes: z.array(z.string()).default([]),
  // Scopes a token must carry, by the short name the provider writes into the
  // token's `scp` / `scope` claim (Entra: "brain.access", not the api:// form).
  required_scopes: z.array(z.string()).default([]),
  // Client (app) ids a token may have been issued to: the allow-list of AI
  // tools. Matched against the token's `azp`, `appid` or `client_id` claim.
  allowed_clients: z.array(z.string()).default([]),
});

// Authentication backend selector. `bearer` (default) keeps the static
// pre-shared-key path. `oauth-external` makes en-quire an OAuth Resource Server:
// it validates JWT access tokens against one or more trusted providers and maps
// the verified identity to scopes via the `rbac` policy. Multiple providers are
// supported concurrently (a request authenticates against any of them).
const AuthSchema = z.object({
  mode: z.enum(['bearer', 'oauth-external']).default('bearer'),
  resource: z.string().optional(), // canonical RS URL advertised in discovery (the expected aud is per provider)
  providers: z.array(OAuthProviderSchema).default([]),
});

const RbacSchema = z.object({
  roles: z.record(z.string(), z.array(CallerScopeSchema)).default({}),
  local_groups: z.record(z.string(), z.array(z.string())).default({}),
  bindings: z.array(RoleBindingSchema).default([]),
  default_role: z.string().nullable().default(null),
  // Caller ids refused whatever their token says. For cutting a person off
  // at once, before a token already issued to them has expired.
  blocked_subjects: z.array(z.string()).default([]),
});

const SemanticSearchSchema = z.object({
  enabled: z.boolean().default(false),
  // Base URL of an OpenAI-compatible embeddings server (e.g.
  // "https://api.openai.com/v1", "http://localhost:1234/v1"). The client
  // appends "/embeddings" — do not include the trailing path.
  endpoint: z.string().optional(),
  model: z.string().optional(),
  dimensions: z.number().int().positive().optional(),
  // Authorisation: literal API key or env var name to read at startup.
  // Prefer api_key_env so secrets don't sit in committed config. When
  // both are set, the env var wins.
  api_key: z.string().nullable().default(null),
  api_key_env: z.string().nullable().default(null),
});

const SearchSchema = z.object({
  semantic: SemanticSearchSchema.prefault({}),
  sync_on_start: z.enum(['blocking', 'background']).default('blocking'),
  batch_size: z.number().int().positive().default(500),
  // Before each doc_search, re-index files in scope that changed on disk
  // outside en-quire (#137). Indexed files are re-checked every search;
  // folders/roots are walked for NEW files at most once per interval
  // (0 = every search).
  refresh_on_search: z.boolean().default(true),
  rescan_interval_ms: z.number().int().nonnegative().default(30_000),
}).loose();
// `loose` (zod 4; formerly `passthrough`) keeps Zod from erroring on unrecognised keys —
// `search.fulltext` was a stale toggle that never gated any code path,
// so it was removed in v0.3. Operators with `fulltext` in their config
// get an explicit deprecation warning at load time (see
// warnLegacyConfigKeys in loader.ts) so the no-op key doesn't quietly
// linger; passthrough only handles the parse, the warning handles the
// operator-visibility side.

const LoggingSchema = z.object({
  level: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
  dir: z.string().nullable().default(null),
  // Log files are evidence, so none is removed unless a number of days is set
  // here. Each removal is itself logged.
  keep_days: z.number().int().min(1).max(3650).nullable().default(null),
  // 'group' lets a log shipper that runs under another account read the files.
  readable_by: z.enum(['owner', 'group']).default('owner'),
});

// Citation feature config. The whole feature is opt-in: `enabled: false` is
// the default. Web citation is independently gated — leaving
// `fetch.http_allowlist` empty (the default) means no external host can be
// cited even if `cite_web` is granted. See README §Citations for the full
// security posture.
const CitationFetchSchema = z.object({
  https_only: z.boolean().default(true),
  http_allowlist: z.array(z.string()).default([]),
  block_private_ranges: z.boolean().default(true),
  allowed_content_types: z.array(z.string()).default([
    'text/html',
    'text/plain',
    'text/markdown',
    'application/json',
    'application/xhtml+xml',
  ]),
  timeout_ms: z.number().int().positive().default(10_000),
  max_bytes: z.number().int().positive().default(5_000_000),
  max_redirects: z.number().int().nonnegative().default(3),
  decompression_factor: z.number().int().positive().default(5),
  strip_query: z.boolean().default(true),
  strip_fragment: z.boolean().default(true),
  allow_userinfo: z.boolean().default(false),
  max_path_chars: z.number().int().positive().default(2048),
  max_host_chars: z.number().int().positive().default(253),
  secret_pattern_reject: z.boolean().default(true),
});

const CitationRateLimitSchema = z.object({
  external_per_minute: z.number().int().nonnegative().default(30),
});

const CitationSchema = z.object({
  enabled: z.boolean().default(false),
  section_heading: z.string().default('Citations'),
  section_position: z.string().default('end'),
  web_appends_propose: z.boolean().default(false),
  // Append an Obsidian block-ID (`^cite-{N}`) to each reference line so
  // `[[#^cite-N]]` self-links resolve in Obsidian. Off by default — the
  // suffix renders literally in non-Obsidian markdown viewers.
  obsidian_block_ids: z.boolean().default(false),
  fetch: CitationFetchSchema.prefault({}),
  rate_limit: CitationRateLimitSchema.prefault({}),
});

const RootGitSchema = z.object({
  enabled: z.boolean().nullable().default(null), // null = auto-detect
  auto_commit: z.boolean().default(true),
  remote: z.string().nullable().default(null),
  pr_hook: z.string().nullable().default(null),
  // HMAC-SHA256 secret used to sign webhook-mode pr_hook bodies (sent as the
  // `X-EnQuire-Signature: sha256=<hex>` header). Ignored for command-mode hooks.
  // Prefer env interpolation over a literal value in committed config.
  pr_hook_secret: z.string().nullable().default(null),
  default_branch: z.string().nullable().default(null), // null = detect from origin HEAD / local branches
  push_proposals: z.boolean().default(false), // push proposal branches to `remote` after commit
});

const DocumentRootSchema = z.object({
  path: z.string(),
  description: z.string().optional(),
  git: RootGitSchema.prefault({}),
});

const ApprovalSchema = z.object({
  // When false (the default), a caller cannot approve a proposal they made
  // themselves: every change needs a second person.
  allow_self_approval: z.boolean().default(false),
  // When false, the approve and reject tools are not offered to agents at
  // all. Decisions are then made only by a person on the review page.
  agents_can_approve: z.boolean().default(true),
});

const ReviewSignInSchema = z.object({
  // OpenID Connect issuer. Microsoft Entra ID:
  //   https://login.microsoftonline.com/<tenant-id>/v2.0
  issuer: z.string(),
  client_id: z.string(),
  // NAME of the environment variable that holds the client secret. The secret
  // itself never goes in this file. Null = public client (PKCE only).
  client_secret_env: z.string().nullable().default(null),
  // Must be registered with the identity provider and end in /review/callback.
  redirect_uri: z.string(),
  scopes: z.array(z.string()).default(['openid', 'profile']),
  // Claim that identifies the person. It decides the no-self-approval rule
  // and is written to history, so it must be a value that never changes.
  // Microsoft Entra ID: `oid`. It must be the same claim the agents' provider
  // uses, or one person is known by two ids.
  subject_claim: z.string().default('sub'),
  // Claim shown as the person's name beside the id (e.g. preferred_username).
  display_claim: z.string().optional(),
  roles_claim: z.string().optional(),
  groups_claim: z.string().optional(),
  algorithms: z.array(z.string()).default([DEFAULT_JWS_ALGORITHM]),
});

const ReviewSchema = z.object({
  // Serve the review page at /review (HTTP transport only).
  enabled: z.boolean().default(false),
  // Sign in to the review page with a work account (OpenID Connect). What
  // the person may do comes from the `rbac` policy, as it does for agents.
  sign_in: ReviewSignInSchema.nullable().default(null),
  // Sign in to the review page with a caller key. For local testing only:
  // refused unless the server listens on loopback with bearer auth.
  test_login: z.boolean().default(false),
  // The file in each folder that tells an AI tool what the folder is for.
  // A new folder gets one, and a line pointing to it in its parent's.
  folder_file: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/).default('START-HERE.md'),
  // Minutes a review session lasts without activity.
  session_minutes: z.number().int().positive().max(720).default(30),
  // Hard limit on a review session, however much it is used. After this the
  // person signs in again, which picks up any change to their role.
  session_max_minutes: z.number().int().positive().max(1440).default(480),
});

export const ConfigSchema = z.object({
  document_roots: z.record(z.string(), DocumentRootSchema),
  database: z.string().optional(), // Path to .enquire.db; defaults to next to config file
  transport: z.enum(['stdio', 'streamable-http']).default('stdio'),
  port: z.number().int().positive().default(3100),
  // Interface to bind the HTTP server to. Defaults to loopback so an
  // operator who flips `transport: streamable-http` doesn't accidentally
  // serve on a LAN. Set to "0.0.0.0" only if you intend network exposure —
  // Bearer auth is required in that case (enforced at startup).
  listen_host: z.string().default('127.0.0.1'),
  search: SearchSchema.prefault({}),
  logging: LoggingSchema.prefault({}),
  callers: z.record(z.string(), CallerConfigSchema).default({}),
  require_read_before_write: z.boolean().default(true),
  citation: CitationSchema.prefault({}),
  rbac: RbacSchema.prefault({}),
  auth: AuthSchema.prefault({}),
  approval: ApprovalSchema.prefault({}),
  review: ReviewSchema.prefault({}),
});

export type RawConfig = z.input<typeof ConfigSchema>;
export type ValidatedConfig = z.output<typeof ConfigSchema>;
