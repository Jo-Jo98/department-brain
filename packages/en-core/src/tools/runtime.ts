// Copyright (c) 2026 Nullproof Studio. MIT License — see LICENSE
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isAbsolute } from 'node:path';
import { canonicaliseScope, resolveFilePath } from '../config/roots.js';
import { EnquireError } from '../shared/errors.js';
import { getLogger } from '../shared/logger.js';
import type { ToolContext } from './context.js';
import type { ToolDefinition, ToolRegistry } from './registry.js';

/**
 * Wrap a handler with diagnostic logging and EnquireError → tool-result conversion.
 * Extracted from server.ts so the same wrapping works for en-quire, en-scribe,
 * and any future tool package.
 */
export function wrapHandler<T>(
  tool: string,
  ctx: ToolContext,
  handler: (args: T, ctx: ToolContext) => Promise<unknown>,
) {
  const logger = getLogger();
  return async (rawArgs: T) => {
    const start = performance.now();
    // Every tool line names the caller, so reads and searches can be traced
    // to a person as writes already can. Under OAuth this is the verified
    // subject claim: the id that never changes. The start line also carries
    // the display name when there is one, so a reader need not look the id up.
    const caller = ctx.caller?.id;
    const callerName = ctx.caller?.name ? { caller_name: ctx.caller.name } : {};
    try {
      const args = canonicalisePathArgs(rawArgs, ctx);
      logger.info('tool:start', { tool, caller, ...callerName, ...extractArgsSummary(args) });
      const result = await handler(args, ctx);
      const durationMs = Math.round(performance.now() - start);
      logger.info('tool:complete', { tool, caller, durationMs });
      return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      const durationMs = Math.round(performance.now() - start);
      const error = err instanceof EnquireError
        ? (() => {
            const errExtras = err as unknown as {
              current_etag?: string;
              candidates?: unknown;
              actual_count?: unknown;
              expected_count?: unknown;
              conflicts?: unknown;
              branch?: unknown;
            };
            return {
              error: err.code,
              message: err.message,
              ...(typeof errExtras.current_etag === 'string' && { current_etag: errExtras.current_etag }),
              ...(Array.isArray(errExtras.candidates) && errExtras.candidates.length > 0
                && { candidates: errExtras.candidates as string[] }),
              ...(typeof errExtras.actual_count === 'number' && { actual_count: errExtras.actual_count }),
              ...(typeof errExtras.expected_count === 'number' && { expected_count: errExtras.expected_count }),
              ...(Array.isArray(errExtras.conflicts) && { conflicts: errExtras.conflicts as string[] }),
              ...(typeof errExtras.branch === 'string' && { branch: errExtras.branch }),
            };
          })()
        : { error: 'internal_error', message: String(err) };
      logger.error('tool:error', { tool, caller, error: error.error, message: messageForLog(error.error, error.message), durationMs });
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(error, null, 2) }],
        isError: true,
      };
    }
  };
}

/** Errors whose message is written by the server and never quotes a document. */
const SAFE_TO_LOG = new Set([
  'permission_denied', 'precondition_failed', 'proposal_requires_git', 'path_traversal',
  'encoding_error', 'merge_conflict', 'self_approval_blocked',
]);

/**
 * The part of an error message that may go into the log.
 *
 * The caller gets the whole message. It can quote the document: an anchor that
 * was not found, the headings that came close. People who may read the log are
 * often not people who may read the document, so the log keeps only what comes
 * before the first quotation mark or line break.
 */
export function messageForLog(code: string, message: string): string {
  if (SAFE_TO_LOG.has(code)) return message;
  const cut = message.search(/["\n\r]/);
  return cut < 0 ? message : `${message.slice(0, cut).trim()} (the rest is not logged: it may quote a document)`;
}

/** Tool arguments that name a single document. */
const PATH_ARGS = ['file', 'source', 'destination', 'target_file'] as const;

/**
 * Rewrite absolute filesystem paths in document-path and `scope` arguments to
 * root syntax (#152) before the handler runs, so RBAC checks, logs and
 * resolution all see the same `root/relative` path. Paths outside every root
 * throw here, before any handler code. Relative paths pass through untouched.
 */
function canonicalisePathArgs<T>(args: T, ctx: ToolContext): T {
  if (!args || typeof args !== 'object') return args;
  const a = args as Record<string, unknown>;
  let out: Record<string, unknown> | undefined;
  for (const key of PATH_ARGS) {
    const value = a[key];
    if (typeof value === 'string' && isAbsolute(value)) {
      out ??= { ...a };
      out[key] = resolveFilePath(ctx.config.document_roots, value).prefixedPath;
    }
  }
  if (typeof a.scope === 'string' && isAbsolute(a.scope)) {
    out ??= { ...a };
    out.scope = canonicaliseScope(ctx.config.document_roots, a.scope);
  }
  return (out ?? args) as T;
}

/** Extract loggable fields from tool args (file, section, scope, query) — avoids logging content blobs. */
export function extractArgsSummary(args: unknown): Record<string, string> {
  if (!args || typeof args !== 'object') return {};
  const summary: Record<string, string> = {};
  const a = args as Record<string, unknown>;
  if (typeof a.file === 'string') summary.file = a.file;
  if (typeof a.section === 'string') summary.section = a.section;
  if (typeof a.scope === 'string') summary.scope = a.scope;
  if (typeof a.query === 'string') summary.query = a.query;
  return summary;
}

/**
 * The tools an agent is offered. When `approval.agents_can_approve` is false,
 * the approve and reject tools are left out, so a decision on a proposal can
 * only be made by a person on the review page.
 */
export function agentVisibleTools(
  tools: ToolDefinition[],
  config: ToolContext['config'] | undefined,
): ToolDefinition[] {
  if (config?.approval?.agents_can_approve !== false) return tools;
  return tools.filter((t) => !/_proposal_(approve|reject)$/.test(t.name));
}

/**
 * Bind every tool in the registry to the MCP server, wrapping each handler
 * with logging and error conversion.
 */
export function attachRegistry(
  server: McpServer,
  registry: ToolRegistry,
  ctx: ToolContext,
): void {
  for (const tool of agentVisibleTools(registry.all(), ctx.config)) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.schema,
        annotations: tool.annotations,
      },
      wrapHandler(tool.name, ctx, tool.handler as ToolDefinition['handler']),
    );
  }
}
