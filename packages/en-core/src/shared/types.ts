// Copyright (c) 2026 Nullproof Studio. MIT License — see LICENSE
import type { JWK } from 'jose';
import type { Position } from 'unist';

/**
 * A node in the section tree built from heading hierarchy.
 * References positions in the original markdown string.
 */
export interface SectionNode {
  heading: {
    text: string;
    level: number; // 1-6
    position: Position;
    /** Stable `^id` anchor token on the heading line, if present (see anchors.ts) */
    anchorId?: string;
  };
  /** Byte offset in original string where section body begins (after heading line) */
  bodyStartOffset: number;
  /** Byte offset where section body ends (before next heading of same/higher level) */
  bodyEndOffset: number;
  /** Offset where the heading line starts */
  headingStartOffset: number;
  /** Offset where the entire section ends (including children) */
  sectionEndOffset: number;
  children: SectionNode[];
  parent: SectionNode | null;
  /** Position among siblings (0-indexed) */
  index: number;
  /** Depth from root (0-indexed) */
  depth: number;
}

/** Heading text address: exact match on heading content */
export interface TextAddress {
  type: 'text';
  text: string;
}

/** Hierarchical path address: "Parent > Child > Grandchild" */
export interface PathAddress {
  type: 'path';
  segments: string[];
}

/** Positional index address: [0, 1, 0] */
export interface IndexAddress {
  type: 'index';
  indices: number[];
}

/** Glob pattern address: "1.1*" or "Check*" */
export interface PatternAddress {
  type: 'pattern';
  pattern: string;
}

/** Dot-separated key path address for YAML: "services.api.environment" */
export interface DotPathAddress {
  type: 'dotpath';
  segments: string[];
}

/** Stable anchor address: "^store-map" — matches a heading's `^id` token */
export interface AnchorAddress {
  type: 'anchor';
  id: string;
}

export type SectionAddress =
  | TextAddress
  | PathAddress
  | IndexAddress
  | PatternAddress
  | DotPathAddress
  | AnchorAddress;

/** Position for inserting a new section relative to an anchor */
export type InsertPosition = 'before' | 'after' | 'child_start' | 'child_end';

/** Entry in a document outline */
export interface OutlineEntry {
  level: number;
  text: string;
  /** Stable `^id` anchor for the section, if it has one. */
  id?: string;
  path: string;
  line_start: number;
  line_end: number;
  char_count: number;
  /** Word count for prose content. Omitted for non-prose formats (e.g. YAML). */
  word_count?: number;
  has_children: boolean;
  /** Whether the section has its own body text (vs being a structural container) */
  has_content: boolean;
  /** First N characters of section body text (only when include_preview is true) */
  preview?: string;
}

/** Search result entry */
export interface SearchResult {
  file: string;
  section_path: string;
  section_heading: string;
  section_level: number;
  snippet: string;
  score: number;
  line_start: number;
  line_end: number;
  breadcrumb: string[];
}

/** Find-replace match for preview mode */
export interface FindReplaceMatch {
  id: number;
  line: number;
  section_path: string;
  context: string;
  in_code_block: boolean;
}

/** Options for find-replace operations */
export interface FindReplaceOptions {
  regex?: boolean;
  flags?: string;
  preview?: boolean;
  apply_matches?: number[];
  expected_count?: number;
}

/** Result of a write operation */
export interface WriteResult {
  success: boolean;
  file: string;
  section?: string;
  mode: 'write' | 'propose';
  branch?: string;
  commit?: string;
  diff?: string;
}

/** Line ending style detected in a document */
export type LineEnding = '\n' | '\r\n' | '\r';

/** Detected encoding metadata for a file */
export interface EncodingInfo {
  hasBom: boolean;
  lineEnding: LineEnding;
}

/** Permission types for RBAC */
export type Permission =
  | 'read'
  | 'write'
  | 'propose'
  | 'approve'
  | 'search'
  // Citation permissions. `cite` covers en-quire managed paths and file://
  // sources. `cite_web` is required additionally for https?:// — the egress
  // capability is gated separately so a deployer can grant local-only
  // citation without enabling web fetch.
  | 'cite'
  | 'cite_web';

/** Caller identity resolved from transport context */
export interface CallerIdentity {
  /**
   * The value that identifies the caller. Every decision uses this: permission
   * checks, the no-self-approval rule, proposal branches and the logs. Under
   * OAuth it is the provider's `subject_claim`, which should be a value that
   * never changes (for Microsoft Entra ID, `oid`).
   */
  id: string;
  scopes: CallerScope[];
  /**
   * A name for people to read, from the provider's `display_claim`. Shown
   * beside the id on the review page and in history. Never used to decide
   * anything: a display name can change or be reassigned.
   */
  name?: string;
}

/** A permission scope for a caller */
export interface CallerScope {
  path: string;
  permissions: Permission[];
}

/** Git configuration per document root */
export interface RootGitConfig {
  enabled: boolean | null; // null = auto-detect
  auto_commit: boolean;
  remote: string | null;
  pr_hook: string | null;
  pr_hook_secret: string | null; // HMAC-SHA256 secret for webhook-mode pr_hook signing
  default_branch: string | null; // null = detect from origin HEAD / local branches
  push_proposals: boolean; // push proposal branches to `remote` after commit
}

/** A resolved document root */
export interface ResolvedRoot {
  name: string;
  path: string; // absolute path
  description?: string;
  git: RootGitConfig;
}

/** Resolved (validated + defaults applied) configuration */
export interface ResolvedConfig {
  document_roots: Record<string, ResolvedRoot>;
  database: string; // absolute path to .enquire.db
  transport: 'stdio' | 'streamable-http';
  port: number;
  listen_host: string; // Interface to bind the HTTP server to (default 127.0.0.1)
  search: {
    sync_on_start: 'blocking' | 'background';
    batch_size: number;
    refresh_on_search: boolean;
    rescan_interval_ms: number;
    semantic: {
      enabled: boolean;
      endpoint?: string;
      model?: string;
      dimensions?: number;
      api_key?: string | null;
      api_key_env?: string | null;
    };
  };
  logging: {
    level: 'error' | 'warn' | 'info' | 'debug';
    dir: string | null;
    keep_days?: number | null;
    readable_by?: 'owner' | 'group';
  };
  callers: Record<string, CallerConfig>;
  require_read_before_write: boolean;
  citation: ResolvedCitationConfig;
  /**
   * Role-based access policy. Always populated by the loader (empty when the
   * `rbac` block is absent). Optional on the type so the many hand-built
   * `ResolvedConfig` literals in tests stay valid without restating it.
   */
  rbac?: ResolvedRbacConfig;
  /**
   * Authentication backend. Always populated by the loader (defaults to
   * `{ mode: 'bearer' }`). Optional on the type so existing `ResolvedConfig`
   * literals in tests stay valid.
   */
  auth?: ResolvedAuthConfig;
  /**
   * Approval rules. Always populated by the loader (self-approval blocked
   * unless configured otherwise). Optional on the type so existing
   * `ResolvedConfig` literals in tests stay valid; when absent, self-approval
   * is blocked.
   */
  approval?: {
    allow_self_approval: boolean;
    /** False removes the approve and reject tools from what agents are offered. */
    agents_can_approve?: boolean;
  };
  /**
   * The browser review page. Always populated by the loader (disabled by
   * default). Optional on the type so existing literals in tests stay valid.
   */
  review?: {
    enabled: boolean;
    test_login: boolean;
    session_minutes: number;
    /** Hard limit on a review session, however much it is used (default 480). */
    session_max_minutes?: number;
    /** Name of the guide file in each folder (default `START-HERE.md`). */
    folder_file?: string;
    /** Work-account sign-in (OpenID Connect). Null when not configured. */
    sign_in?: ResolvedReviewSignIn | null;
  };
}

/** Work-account sign-in for the review page. The client secret is not held here. */
export interface ResolvedReviewSignIn {
  issuer: string;
  client_id: string;
  /** Name of the environment variable holding the client secret, or null. */
  client_secret_env: string | null;
  redirect_uri: string;
  scopes: string[];
  subject_claim: string;
  /** Claim shown as the person's name. Display only. */
  display_claim?: string;
  roles_claim?: string;
  groups_claim?: string;
  algorithms: string[];
}

/** A single role binding: one selector → one or more roles. */
export interface ResolvedRoleBinding {
  user?: string;
  domain?: string;
  idp_group?: string;
  idp_role?: string;
  local_group?: string;
  roles: string[];
}

/** Resolved (validated) role-based access policy. */
export interface ResolvedRbacConfig {
  roles: Record<string, CallerScope[]>;
  local_groups: Record<string, string[]>;
  bindings: ResolvedRoleBinding[];
  default_role: string | null;
  /**
   * Caller ids that are refused whatever their token says. For cutting off a
   * person at once: a token already issued stays valid until it expires, and
   * this is checked on every request.
   */
  blocked_subjects?: string[];
}

/** A trusted OAuth provider for `auth.mode: oauth-external`. */
export interface ResolvedOAuthProvider {
  issuer: string;
  jwks_uri?: string;
  /**
   * Pinned verification keys (from `jwks_file`). When present they are used
   * instead of fetching the JWKS, so token trust does not depend on the TLS
   * certificate of the provider's JWKS endpoint.
   */
  jwks?: { keys: JWK[] };
  audience: string;
  algorithms: string[];
  subject_claim: string;
  /** Claim shown as the caller's name. Display only; never decides anything. */
  display_claim?: string;
  groups_claim?: string;
  roles_claim?: string;
  domain_claim?: string;
  /** Scopes advertised to clients; empty when the IdP needs none requested. */
  scopes?: string[];
  /**
   * Scopes a token MUST carry (its `scp` or `scope` claim), by the short name
   * the provider writes into the token. Empty means no check. A token issued
   * to an app with no person signed in carries no scope, so this also refuses
   * app-only tokens.
   */
  required_scopes?: string[];
  /**
   * Client (app) ids a token may have been issued to (its `azp`, `appid` or
   * `client_id` claim). Empty means any client. This is the server's own
   * list of the AI tools allowed to connect.
   */
  allowed_clients?: string[];
}

/** Resolved (validated) authentication backend configuration. */
export interface ResolvedAuthConfig {
  mode: 'bearer' | 'oauth-external';
  resource?: string;
  providers: ResolvedOAuthProvider[];
}

/**
 * Citation feature config — opt-in. With `enabled: false` (default) the
 * doc_cite and doc_cite_reverify tools refuse to run. Web citation is also
 * gated by an empty `fetch.http_allowlist` (no-op default) and the
 * `cite_web` permission, both of which must be explicitly granted.
 */
export interface ResolvedCitationConfig {
  enabled: boolean;
  section_heading: string;
  section_position: string;
  web_appends_propose: boolean;
  /** When true, doc_cite appends `^cite-{N}` to each reference line so
   *  Obsidian's `[[#^cite-N]]` self-links resolve. Off by default. */
  obsidian_block_ids: boolean;
  fetch: {
    https_only: boolean;
    http_allowlist: string[];
    block_private_ranges: boolean;
    allowed_content_types: string[];
    timeout_ms: number;
    max_bytes: number;
    max_redirects: number;
    decompression_factor: number;
    strip_query: boolean;
    strip_fragment: boolean;
    allow_userinfo: boolean;
    max_path_chars: number;
    max_host_chars: number;
    secret_pattern_reject: boolean;
  };
  rate_limit: {
    external_per_minute: number;
  };
}

/** Caller configuration from config file */
export interface CallerConfig {
  key?: string;
  scopes: CallerScope[];
}
