// Copyright (c) 2026 Department Brain contributors. MIT License — see LICENSE
//
// The read-only browse view: folders and documents a person may read, and
// nothing that tells them what else exists.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { simpleGit } from 'simple-git';
import { GitOperations, initSearchSchema } from '@nullproof-studio/en-core';
import type { ResolvedConfig, RootContext } from '@nullproof-studio/en-core';
import { createMcpHttpServer, type McpHttpServerHandle } from '../../../src/http-server.js';

const KEY = {
  rep: 'k-rep-000000000000000000000000000000000001',
  owner: 'k-owner-0000000000000000000000000000000002',
  hr: 'k-hr-0000000000000000000000000000000000003',
};

let dir: string;
let db: Database.Database;
let handle: McpHttpServerHandle;
let base: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'review-browse-'));
  mkdirSync(join(dir, 'sales', 'playbooks'), { recursive: true });
  mkdirSync(join(dir, 'sales', 'pricing'), { recursive: true });
  mkdirSync(join(dir, 'hr'));
  writeFileSync(join(dir, 'START-HERE.md'), '# Start here\n');
  writeFileSync(join(dir, 'sales', 'playbooks', 'discovery.md'), '# Discovery\n\nAsk <b>first</b> & listen.\nPay​ now.\n<!-- hidden note -->\n');
  writeFileSync(join(dir, 'sales', 'playbooks', 'objections.md'), '# Objections\n');
  writeFileSync(join(dir, 'sales', 'pricing', 'discounts.md'), '# Discounts\n\nFloor price is SECRETFLOOR.\n');
  writeFileSync(join(dir, 'hr', 'pay.md'), '# Pay\n\nBands are SECRETBAND.\n');
  const g = simpleGit(dir);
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
      brain: { name: 'brain', path: dir, git: { enabled: true, auto_commit: true, remote: null, pr_hook: null, default_branch: null, push_proposals: false } },
    },
    database: ':memory:', transport: 'streamable-http', port: 0, listen_host: '127.0.0.1',
    search: { sync_on_start: 'blocking', batch_size: 100, semantic: { enabled: false } },
    logging: { level: 'error', dir: null },
    require_read_before_write: false,
    callers: {
      rep: { key: KEY.rep, scopes: [
        { path: 'brain/START-HERE.md', permissions: ['read'] },
        { path: 'brain/sales/playbooks/**', permissions: ['read', 'search', 'propose'] },
      ] },
      owner: { key: KEY.owner, scopes: [
        { path: 'brain/START-HERE.md', permissions: ['read'] },
        { path: 'brain/sales/**', permissions: ['read', 'search', 'propose', 'approve'] },
      ] },
      hr: { key: KEY.hr, scopes: [{ path: 'brain/hr/**', permissions: ['read', 'approve'] }] },
    },
    auth: { mode: 'bearer', providers: [] },
    approval: { allow_self_approval: false, agents_can_approve: false },
    review: { enabled: true, test_login: true, session_minutes: 30 },
  } as unknown as ResolvedConfig;
  const roots: Record<string, RootContext> = { brain: { root: config.document_roots.brain, git: new GitOperations(dir, true) } };
  handle = createMcpHttpServer({ config, db, roots, realm: 'test', createMcpServer: () => { throw new Error('unused'); } });
  await new Promise<void>((resolve) => handle.httpServer.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(handle.httpServer.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => handle.httpServer.close(() => resolve()));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Reply { status: number; text: string }

async function get(path: string, cookie?: string): Promise<Reply> {
  const res = await fetch(base + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  return { status: res.status, text: await res.text() };
}

async function signIn(who: keyof typeof KEY): Promise<string> {
  const res = await fetch(`${base}/review/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `key=${KEY[who]}`,
  });
  return res.headers.get('set-cookie')!.split(';')[0];
}

const browse = (path: string, cookie: string) => get(`/review/browse?path=${encodeURIComponent(path)}`, cookie);
const doc = (path: string, cookie: string) => get(`/review/doc?path=${encodeURIComponent(path)}`, cookie);
/** The page with the signed-in name and token removed, so two people's pages can be compared. */
const anonymous = (html: string) => html.replace(/Signed in as [^<]+/, '').replace(/value="[0-9a-f]{64}"/, '');

describe('browsing folders', () => {
  it('needs a session', async () => {
    const res = await get('/review/browse');
    expect(res.status).toBe(401);
    expect(res.text).toContain('Sign in to review changes');
    expect((await get('/review/doc?path=brain/START-HERE.md')).status).toBe(401);
  });

  it('shows the rep only the folders that hold something they may read', async () => {
    const cookie = await signIn('rep');
    const top = await browse('', cookie);
    expect(top.text).toContain('>brain</a>');
    const brain = await browse('brain', cookie);
    expect(brain.text).toContain('>sales</a>');
    expect(brain.text).toContain('START-HERE.md');
    expect(brain.text).not.toContain('>hr</a>');
    const sales = await browse('brain/sales', cookie);
    expect(sales.text).toContain('>playbooks</a>');
    expect(sales.text).not.toContain('pricing');
    const playbooks = await browse('brain/sales/playbooks', cookie);
    expect(playbooks.text).toContain('discovery.md');
    expect(playbooks.text).toContain('objections.md');
  });

  it('counts only the documents the person may read', async () => {
    const rep = await browse('brain', await signIn('rep'));
    expect(rep.text).toContain('2 documents');
    const owner = await browse('brain', await signIn('owner'));
    expect(owner.text).toContain('3 documents');
  });

  it('tells an owner which folders they approve changes in', async () => {
    const owner = await browse('brain', await signIn('owner'));
    expect(owner.text).toContain('You approve changes here');
    const rep = await browse('brain', await signIn('rep'));
    expect(rep.text).not.toContain('You approve changes here');
  });

  it('shows HR their folder and nothing of sales', async () => {
    const cookie = await signIn('hr');
    const brain = await browse('brain', cookie);
    expect(brain.text).toContain('>hr</a>');
    expect(brain.text).not.toContain('sales');
    expect(brain.text).not.toContain('START-HERE');
  });

  it('answers a folder the person may not see exactly as it answers one that does not exist', async () => {
    const cookie = await signIn('rep');
    const hidden = await browse('brain/hr', cookie);
    const missing = await browse('brain/no-such-folder', cookie);
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(hidden.text).toBe(missing.text);
    expect((await browse('brain/sales/pricing', cookie)).text).toBe(missing.text);
  });

  it('refuses paths that try to climb out', async () => {
    const cookie = await signIn('rep');
    for (const p of ['brain/sales/playbooks/../pricing', '../', 'brain/./sales', 'brain//sales', 'brain\\sales', '/etc']) {
      const res = await browse(p, cookie);
      expect(res.status, p).toBe(404);
      expect(res.text, p).not.toContain('discounts');
    }
  });
});

describe('reading a document', () => {
  it('shows it as text, never as live HTML, with hidden text called out', async () => {
    const res = await doc('brain/sales/playbooks/discovery.md', await signIn('rep'));
    expect(res.status).toBe(200);
    expect(res.text).toContain('Ask &lt;b&gt;first&lt;/b&gt; &amp; listen.');
    expect(res.text).not.toContain('<b>first</b>');
    expect(res.text).toContain('<mark class="hid" title="zero width space">U+200B</mark>');
    expect(res.text).toContain('This document contains text a reader may not see');
    expect(res.text).toContain('hidden note');
  });

  it('says so when a document has no hidden text', async () => {
    const res = await doc('brain/sales/playbooks/objections.md', await signIn('rep'));
    expect(res.text).toContain('No hidden text found in this document.');
  });

  it('answers a document the person may not read exactly as it answers one that does not exist', async () => {
    const cookie = await signIn('rep');
    const hidden = await doc('brain/hr/pay.md', cookie);
    const missing = await doc('brain/hr/no-such-file.md', cookie);
    expect(hidden.status).toBe(404);
    expect(hidden.text).toBe(missing.text);
    expect(hidden.text).not.toContain('SECRETBAND');
    const pricing = await doc('brain/sales/pricing/discounts.md', cookie);
    expect(pricing.status).toBe(404);
    expect(pricing.text).not.toContain('SECRETFLOOR');
  });

  it('refuses paths that try to reach another folder or the file system', async () => {
    const cookie = await signIn('rep');
    for (const p of ['brain/sales/playbooks/../pricing/discounts.md', 'brain/sales/playbooks/../../hr/pay.md', '/etc/hosts', 'brain/.git/config', `${dir}/hr/pay.md`, 'brain/hr/pay.md\0.md']) {
      const res = await doc(p, cookie);
      expect(res.status, p).toBe(404);
      expect(res.text, p).not.toMatch(/SECRET|localhost|repositoryformatversion/);
    }
  });

  it('lets the owner read what the rep cannot', async () => {
    const res = await doc('brain/sales/pricing/discounts.md', await signIn('owner'));
    expect(res.status).toBe(200);
    expect(res.text).toContain('SECRETFLOOR');
  });

  it('gives two people with the same view the same page', async () => {
    const a = await doc('brain/sales/playbooks/objections.md', await signIn('rep'));
    const b = await doc('brain/sales/playbooks/objections.md', await signIn('owner'));
    expect(anonymous(a.text)).toBe(anonymous(b.text));
  });
});

describe('finding your way around', () => {
  it('links Changes and Browse from every signed-in page', async () => {
    const cookie = await signIn('owner');
    for (const p of ['/review', '/review/browse', '/review/doc?path=brain/START-HERE.md']) {
      const res = await get(p, cookie);
      expect(res.text, p).toContain('href="/review/browse"');
      expect(res.text, p).toContain('>Changes</a>');
    }
  });

  it('shows where you are, with links back up', async () => {
    const res = await browse('brain/sales/playbooks', await signIn('rep'));
    expect(res.text).toContain('href="/review/browse">All folders</a>');
    expect(res.text).toContain('href="/review/browse?path=brain%2Fsales">sales</a>');
  });
});
