// Copyright (c) 2026 Department Brain contributors. MIT License — see LICENSE
//
// Every tool log line names the caller, so "who read this document?" can be
// answered from the logs.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { wrapHandler, getLogger, PermissionDeniedError } from '@nullproof-studio/en-core';
import type { ToolContext } from '@nullproof-studio/en-core';

const ctxFor = (id?: string) => (id
  ? { caller: { id, scopes: [] } }
  : {}) as unknown as ToolContext;

afterEach(() => { vi.restoreAllMocks(); });

function spy() {
  const logger = getLogger();
  const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);
  const error = vi.spyOn(logger, 'error').mockImplementation(() => logger);
  const lines = (s: typeof info, message: string) =>
    s.mock.calls.filter((c) => c[0] === message).map((c) => c[1] as Record<string, unknown>);
  return { info, error, lines };
}

describe('tool log lines', () => {
  it('name the caller on start and complete, with what was read', async () => {
    const { info, lines } = spy();
    await wrapHandler('doc_read', ctxFor('alice@example.com'), async () => ({ ok: true }))({ file: 'docs/hr/pay.md' });
    expect(lines(info, 'tool:start')).toEqual([{ tool: 'doc_read', caller: 'alice@example.com', file: 'docs/hr/pay.md' }]);
    expect(lines(info, 'tool:complete')[0]).toMatchObject({ tool: 'doc_read', caller: 'alice@example.com' });
  });

  it('name the caller on a search', async () => {
    const { info, lines } = spy();
    await wrapHandler('doc_search', ctxFor('bob'), async () => ({ results: [] }))({ query: 'salary', scope: 'docs/hr' });
    expect(lines(info, 'tool:start')[0]).toMatchObject({ tool: 'doc_search', caller: 'bob', query: 'salary', scope: 'docs/hr' });
  });

  it('name the caller on a refused call', async () => {
    const { error, lines } = spy();
    const result = await wrapHandler('doc_read', ctxFor('mallory'), async () => {
      throw new PermissionDeniedError('mallory', 'read', 'docs/hr/pay.md');
    })({ file: 'docs/hr/pay.md' });
    expect(result.isError).toBe(true);
    expect(lines(error, 'tool:error')[0]).toMatchObject({ tool: 'doc_read', caller: 'mallory', error: 'permission_denied' });
  });

  it('still work when there is no caller in the context', async () => {
    const { info, lines } = spy();
    await wrapHandler('doc_read', ctxFor(), async () => ({ ok: true }))({ file: 'docs/a.md' });
    expect(lines(info, 'tool:start')[0]).toMatchObject({ tool: 'doc_read', file: 'docs/a.md' });
    expect(lines(info, 'tool:start')[0].caller).toBeUndefined();
  });
});
