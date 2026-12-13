// Copyright (c) 2026 Department Brain contributors. MIT License — see LICENSE
/**
 * The review page: where a person approves or rejects proposed changes.
 *
 * Rules enforced here, on top of the ones in the core approve handler:
 *   - A decision needs a signed-in browser session and a matching CSRF token.
 *   - The reviewer must hold `approve` on EVERY file the proposal touches,
 *     not only the file the proposal is named after.
 *   - A change with hidden-text warnings needs an explicit acknowledgement.
 *   - A change too large to show in full cannot be approved here.
 *   - A rejection needs a reason.
 * The core handler adds: `approve` permission on the target file, no
 * self-approval, a clean merge, and the Approved-by / Proposed-by record.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import {
  checkPermission,
  listDocumentFiles,
  readDocument,
  parseProposalBranch,
  parseCommitMessage,
  handleProposalApprove,
  handleProposalReject,
  EnquireError,
  ValidationError,
  getLogger,
  getProductName,
  rememberCallerName,
  callerNameOf,
} from '@nullproof-studio/en-core';
import type {
  AuthBackend,
  CallerIdentity,
  ResolvedConfig,
  RootContext,
  ToolContext,
} from '@nullproof-studio/en-core';
import { parseUnifiedDiff, touchedPaths, type DiffFile } from './unified-diff.js';
import { scanAddedText, hasWarnings, type Finding } from './hidden-text.js';
import { proposeNewFolder, DEFAULT_GUIDE_FILE } from './new-folder.js';
import {
  CSS, MAX_ROWS, MAX_DOC_LINES, loginPage, signedInPage, queuePage, changePage, messagePage, browsePage, documentPage, newFolderPage,
  type Chrome, type ChangeView, type Decision, type Flash, type QueueItem, type SignInMode,
  type BrowseFolder, type BrowseDocument,
} from './pages.js';
import { WorkAccountSignIn, type SignInFailure } from './sign-in.js';

export interface ReviewOptions {
  config: ResolvedConfig;
  db: Database.Database;
  roots: Record<string, RootContext>;
  authBackend: AuthBackend;
}

interface Session {
  caller: CallerIdentity;
  csrf: string;
  /** Moves forward each time the session is used. */
  expires: number;
  /** When the person signed in. The hard limit counts from here. */
  started: number;
}

const COOKIE = 'dbr_session';
/** Ties a work-account sign-in to the browser that started it. */
const SIGNIN_COOKIE = 'dbr_signin';
const MAX_FORM_BYTES = 64 * 1024;

const SIGNIN_FAILURES: Record<SignInFailure, string> = {
  expired: 'That sign-in took too long or was already used. Try again.',
  wrong_browser: 'That sign-in was started in a different browser. Try again from here.',
  provider_error: 'The sign-in service could not be reached. Try again in a moment.',
  token_error: 'The sign-in service refused the request. Tell whoever runs this service.',
  invalid_token: 'The sign-in could not be verified. Try again.',
  no_access: 'You signed in, but you have not been given access to review changes. Ask whoever runs this service to give you a role.',
};
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILURES = 8;

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  // Not `no-referrer`: under that policy a browser sends `Origin: null` on
  // this page's own form posts, which is indistinguishable from a post made
  // by another site. `same-origin` keeps the real origin on our own posts
  // and still sends nothing to other sites.
  'Referrer-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

const sameId = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams | null> {
  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_FORM_BYTES) return null;
    chunks.push(buf);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf-8'));
}

/** Merge per-file findings into one list, adding up counts. */
function mergeFindings(lists: Finding[][]): Finding[] {
  const byId = new Map<string, Finding>();
  for (const list of lists) {
    for (const f of list) {
      const prev = byId.get(f.id);
      if (!prev) { byId.set(f.id, { ...f, examples: [...f.examples] }); continue; }
      prev.count += f.count;
      if (f.severity === 'warn') { prev.severity = 'warn'; prev.detail = f.detail; }
      prev.examples = [...new Set([...prev.examples, ...f.examples])].slice(0, 8);
    }
  }
  return [...byId.values()].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'warn' ? -1 : 1));
}

export function createReviewHandler(options: ReviewOptions) {
  const { config, db, roots, authBackend } = options;
  const log = getLogger();
  const sessions = new Map<string, Session>();
  const loginFailures = new Map<string, { count: number; resetAt: number }>();
  const sessionMs = (config.review?.session_minutes ?? 30) * 60 * 1000;
  // A session holds the rights the person had when they signed in. Without a
  // hard limit, a session that stays in use would keep those rights for ever,
  // whatever had happened to the person's role since.
  const sessionMaxMs = Math.max(sessionMs, (config.review?.session_max_minutes ?? 480) * 60 * 1000);
  const workAccount = config.review?.sign_in ? new WorkAccountSignIn(config.review.sign_in, config.rbac) : null;
  const mode: SignInMode = workAccount ? 'work-account' : 'key';
  const guideFile = config.review?.folder_file ?? DEFAULT_GUIDE_FILE;

  db.exec(`CREATE TABLE IF NOT EXISTS review_decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    decided_at TEXT NOT NULL,
    root TEXT NOT NULL,
    branch TEXT NOT NULL,
    file TEXT NOT NULL,
    proposer TEXT NOT NULL,
    decided_by TEXT NOT NULL,
    decision TEXT NOT NULL,
    note TEXT
  )`);
  const insertDecision = db.prepare(
    `INSERT INTO review_decisions (decided_at, root, branch, file, proposer, decided_by, decision, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const recentDecisions = db.prepare(
    `SELECT decided_at, file, proposer, decided_by, decision, note FROM review_decisions ORDER BY id DESC LIMIT 200`,
  );

  const send = (res: ServerResponse, status: number, html: string, extra: Record<string, string | string[]> = {}) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS, ...extra });
    res.end(html);
  };
  const redirect = (res: ServerResponse, to: string, extra: Record<string, string | string[]> = {}) => {
    res.writeHead(303, { Location: to, ...SECURITY_HEADERS, ...extra });
    res.end();
  };

  const sessionOf = (req: IncomingMessage): { id: string; session: Session } | null => {
    const id = readCookie(req, COOKIE);
    if (!id) return null;
    const session = sessions.get(id);
    if (!session) return null;
    const now = Date.now();
    if (session.expires < now || now - session.started > sessionMaxMs) { sessions.delete(id); return null; }
    session.expires = now + sessionMs;
    return { id, session };
  };

  const secureFlag = (req: IncomingMessage): string => (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');
  const cookieFor = (req: IncomingMessage, id: string, maxAgeSeconds: number): string =>
    `${COOKIE}=${id}; Path=/review; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secureFlag(req)}`;
  // Lax, not Strict: the browser comes back from the identity provider, and a
  // Strict cookie is not sent on a navigation another site started. It only
  // carries a random value that is checked once and then cleared.
  const signInCookieFor = (req: IncomingMessage, value: string, maxAgeSeconds: number): string =>
    `${SIGNIN_COOKIE}=${value}; Path=/review; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secureFlag(req)}`;

  const startSession = (caller: CallerIdentity): string => {
    const id = randomBytes(32).toString('hex');
    const now = Date.now();
    sessions.set(id, { caller, csrf: randomBytes(32).toString('hex'), expires: now + sessionMs, started: now });
    rememberCallerName(db, caller);
    return id;
  };

  /**
   * Was this post made by this site's own page?
   *
   * Browsers state it directly in `Sec-Fetch-Site`, so that decides when it
   * is present. Older browsers send only `Origin`, which must then name this
   * site; `Origin: null` cannot be told apart from another site, so it is
   * refused. A client that sends neither header is not a browser, and the
   * session cookie and CSRF token still stand between it and any decision.
   */
  const sameOrigin = (req: IncomingMessage): boolean => {
    const site = req.headers['sec-fetch-site'];
    if (typeof site === 'string') return site === 'same-origin';
    const origin = req.headers.origin;
    if (!origin) return true;
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  };

  const ctxFor = (caller: CallerIdentity): ToolContext => ({ config, roots, caller, db });

  async function loadProposals(): Promise<QueueItem[]> {
    const items: QueueItem[] = [];
    for (const [rootName, rootCtx] of Object.entries(roots)) {
      const git = rootCtx.git;
      if (!git?.available) continue;
      for (const branch of await git.listBranches('propose/')) {
        try {
          const { caller: proposer, file, timestamp } = parseProposalBranch(branch, rootName);
          let created = timestamp;
          let operation = '';
          let target = '';
          let note = '';
          let summary = '';
          try {
            const tip = await git.getProposalTipCommit(branch);
            created = tip.authorDate;
            summary = tip.diffSummary;
            const meta = parseCommitMessage(tip.message);
            if (meta) { operation = meta.operation; target = meta.target; note = meta.userMessage ?? ''; }
          } catch (err) {
            log.warn('review:tip-inspection-failed', { branch, error: String(err) });
          }
          items.push({
            root: rootName, branch, file, proposer, proposerName: callerNameOf(db, proposer),
            created, operation, target, note, summary,
          });
        } catch {
          // Not a well-formed proposal branch. Ignore it.
        }
      }
    }
    return items.sort((a, b) => a.created.localeCompare(b.created));
  }

  const canApprove = (caller: CallerIdentity, path: string): boolean => checkPermission(caller, 'approve', path).allowed;

  /** Build everything the change page needs, or null if this person may not see the proposal. */
  async function buildView(caller: CallerIdentity, rootName: string, branch: string): Promise<ChangeView | null> {
    const item = (await loadProposals()).find((p) => p.root === rootName && p.branch === branch);
    if (!item) return null;
    const own = sameId(caller.id, item.proposer);
    const owner = canApprove(caller, item.file);
    if (!own && !owner) return null;

    const git = roots[rootName].git!;
    const files: DiffFile[] = parseUnifiedDiff(await git.getDiff(branch));
    const findings = mergeFindings(files.map((f) => scanAddedText(f.addedText)));
    const rowCount = files.reduce((n, f) => n + f.rows.length, 0);
    const truncated = rowCount > MAX_ROWS;

    const blockers: string[] = [];
    if (own) blockers.push('You asked for this change, so someone else has to approve it.');
    const notOwned = touchedPaths(files).map((p) => `${rootName}/${p}`).filter((p) => !canApprove(caller, p));
    if (!own && notOwned.length > 0) {
      blockers.push(`It also changes documents you do not own: ${notOwned.join(', ')}.`);
    }
    if (files.length === 0) blockers.push('It contains no changes.');
    if (files.some((f) => f.binary)) blockers.push('It contains a file that is not text and cannot be shown here.');
    if (truncated) blockers.push('It is too large to show in full on this page.');
    try {
      const merge = await git.checkMergeable(branch);
      if (!merge.can_merge) {
        blockers.push('The document has changed since this was asked for. The change has to be made again on the current version.');
      }
    } catch (err) {
      log.warn('review:mergeable-check-failed', { branch, error: String(err) });
      blockers.push('It could not be checked against the current version of the document.');
    }

    return {
      item, files, findings, blockers, truncated,
      needsAck: hasWarnings(findings),
      canDecide: owner && !own,
    };
  }

  const chromeFor = (s: Session, flash?: Flash): Chrome => ({ who: s.caller.name ?? s.caller.id, csrf: s.csrf, flash });

  /**
   * Every document the person may read, as root-prefixed paths. Browsing is
   * built only from this list, so a folder or document they may not read
   * looks exactly like one that does not exist.
   */
  function readablePaths(caller: CallerIdentity): Array<{ path: string; rootPath: string; relative: string }> {
    const out: Array<{ path: string; rootPath: string; relative: string }> = [];
    for (const [rootName, rootCtx] of Object.entries(roots)) {
      let files: string[] = [];
      try { files = listDocumentFiles(rootCtx.root.path); } catch { files = []; }
      for (const relative of files) {
        const path = `${rootName}/${relative}`;
        if (checkPermission(caller, 'read', path).allowed) out.push({ path, rootPath: rootCtx.root.path, relative });
      }
    }
    return out;
  }

  /** A folder path from the address bar: plain segments only, or null. */
  function cleanPath(raw: string | null): string | null {
    const path = (raw ?? '').replace(/^\/+|\/+$/g, '');
    if (path === '') return '';
    const parts = path.split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..' || /[\\\0]/.test(p))) return null;
    return path;
  }

  /** May this person ask for a new folder inside `path`? They must be able to propose both pieces. */
  const canCreateIn = (caller: CallerIdentity, path: string): boolean =>
    path !== ''
    && checkPermission(caller, 'propose', `${path}/new-folder/${guideFile}`).allowed
    && checkPermission(caller, 'propose', `${path}/${guideFile}`).allowed;

  /** A folder the person can see and may create folders in, or null. */
  function creatableParent(caller: CallerIdentity, rawPath: string | null): string | null {
    const path = cleanPath(rawPath);
    if (!path || !canCreateIn(caller, path)) return null;
    return readablePaths(caller).some((f) => f.path.startsWith(`${path}/`)) ? path : null;
  }

  function showBrowse(res: ServerResponse, s: Session, rawPath: string | null): void {
    const path = cleanPath(rawPath);
    const all = readablePaths(s.caller);
    const prefix = path ? `${path}/` : '';
    const inside = path === null ? [] : all.filter((f) => f.path.startsWith(prefix));
    if (path === null || (path !== '' && inside.length === 0)) {
      send(res, 404, messagePage(chromeFor(s), 'Folder not found', 'There is no folder here that you can see.'));
      return;
    }
    const folders = new Map<string, number>();
    const documents: BrowseDocument[] = [];
    for (const f of inside) {
      const rest = f.path.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash >= 0) {
        const name = rest.slice(0, slash);
        folders.set(name, (folders.get(name) ?? 0) + 1);
      } else {
        let modified = '';
        try { modified = statSync(join(f.rootPath, f.relative)).mtime.toISOString(); } catch { /* shown without a date */ }
        documents.push({ name: rest, path: f.path, modified });
      }
    }
    const folderList: BrowseFolder[] = [...folders.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, count]) => ({
      name,
      path: `${prefix}${name}`,
      documents: count,
      // "Owned" means any new document placed directly in the folder would be theirs to approve.
      owned: canApprove(s.caller, `${prefix}${name}/new-document.md`),
    }));
    log.info('review:browsed', { caller: s.caller.id, path: path || '(all folders)' });
    send(res, 200, browsePage(chromeFor(s), path, folderList, documents, canCreateIn(s.caller, path)));
  }

  function showDocument(res: ServerResponse, s: Session, rawPath: string | null): void {
    const path = cleanPath(rawPath);
    const found = path ? readablePaths(s.caller).find((f) => f.path === path) : undefined;
    if (!found) {
      send(res, 404, messagePage(chromeFor(s), 'Document not found', 'There is no document here that you can see.'));
      return;
    }
    const { content } = readDocument(found.rootPath, found.relative);
    const lines = content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    let modified = '';
    try { modified = statSync(join(found.rootPath, found.relative)).mtime.toISOString(); } catch { /* shown without a date */ }
    log.info('review:read', { caller: s.caller.id, file: found.path });
    send(res, 200, documentPage(chromeFor(s), {
      path: found.path,
      lines: lines.slice(0, MAX_DOC_LINES),
      modified,
      findings: scanAddedText(content),
      truncated: lines.length > MAX_DOC_LINES,
    }));
  }

  async function showQueue(res: ServerResponse, s: Session, flash?: Flash): Promise<void> {
    const all = await loadProposals();
    const mine = all.filter((p) => sameId(s.caller.id, p.proposer));
    const waiting = all.filter((p) => !sameId(s.caller.id, p.proposer) && canApprove(s.caller, p.file));
    const decided = (recentDecisions.all() as Decision[])
      .filter((d) => sameId(s.caller.id, d.proposer) || sameId(s.caller.id, d.decided_by) || canApprove(s.caller, d.file))
      .slice(0, 10)
      .map((d) => ({ ...d, proposer_name: callerNameOf(db, d.proposer), decided_by_name: callerNameOf(db, d.decided_by) }));
    log.info('review:queue', { caller: s.caller.id, waiting: waiting.length, own: mine.length });
    send(res, 200, queuePage(chromeFor(s, flash), waiting, mine, decided));
  }

  const FLASHES: Record<string, Flash> = {
    approved: { kind: 'ok', text: 'Approved. The document has been updated.' },
    rejected: { kind: 'ok', text: 'Rejected. The document was not changed.' },
    proposed: { kind: 'ok', text: 'Sent for approval. The folder appears once someone else approves it.' },
  };

  return async function handleReview(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname.replace(/\/+$/, '') || '/review';
    const method = req.method ?? 'GET';

    try {
      if (method === 'GET' && path === '/review/style.css') {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
        res.end(CSS);
        return;
      }

      if (method === 'POST' && !sameOrigin(req)) {
        send(res, 403, messagePage({}, 'Request refused', 'This request did not come from the review page.'));
        return;
      }

      if (workAccount && method === 'GET' && path === '/review/signin') {
        try {
          const { url: to, binder } = await workAccount.start();
          redirect(res, to, { 'Set-Cookie': signInCookieFor(req, binder, 600) });
        } catch (err) {
          log.error('review:sign-in-start-failed', { error: String(err) });
          send(res, 502, loginPage(SIGNIN_FAILURES.provider_error, mode));
        }
        return;
      }

      if (workAccount && method === 'GET' && path === '/review/callback') {
        const clear = signInCookieFor(req, '', 0);
        const providerError = url.searchParams.get('error');
        const state = url.searchParams.get('state') ?? '';
        const code = url.searchParams.get('code') ?? '';
        if (providerError || !state || !code) {
          // The provider's own wording arrives in the address and could be
          // written by anyone, so it is logged (cut short) and never shown.
          log.warn('review:sign-in-cancelled', { error: providerError?.slice(0, 80) });
          send(res, 400, loginPage('Sign-in was cancelled or did not finish. Try again.', mode), { 'Set-Cookie': clear });
          return;
        }
        const result = await workAccount.finish({ state, code, binder: readCookie(req, SIGNIN_COOKIE) });
        if (!result.ok) {
          // A person who is genuine but has no access is named, so the
          // refusal can be traced. A sign-in that could not be verified has
          // no name to give.
          log.warn('review:login-failed', {
            method: 'work-account', reason: result.reason,
            ...(result.subject ? { caller: result.subject } : {}),
            ...(result.name ? { caller_name: result.name } : {}),
          });
          send(res, result.reason === 'no_access' ? 403 : 401, loginPage(SIGNIN_FAILURES[result.reason], mode), { 'Set-Cookie': clear });
          return;
        }
        const id = startSession(result.caller);
        log.info('review:login', {
          caller: result.caller.id, method: 'work-account',
          ...(result.caller.name ? { caller_name: result.caller.name } : {}),
        });
        send(res, 200, signedInPage(), { 'Set-Cookie': [cookieFor(req, id, Math.floor(sessionMs / 1000)), clear] });
        return;
      }

      // The key form exists only for the test login. With a work-account
      // sign-in configured, a posted key is ignored like any other request
      // without a session.
      if (!workAccount && method === 'POST' && path === '/review/login') {
        const ip = req.socket.remoteAddress ?? 'unknown';
        const now = Date.now();
        const fail = loginFailures.get(ip);
        if (fail && fail.resetAt > now && fail.count >= LOGIN_MAX_FAILURES) {
          send(res, 429, loginPage('Too many attempts. Wait a few minutes and try again.'));
          return;
        }
        const form = await readForm(req);
        const key = form?.get('key')?.trim() ?? '';
        const outcome = key ? await authBackend.authenticate(`Bearer ${key}`) : null;
        if (!outcome || !outcome.ok) {
          const entry = fail && fail.resetAt > now ? fail : { count: 0, resetAt: now + LOGIN_WINDOW_MS };
          entry.count++;
          loginFailures.set(ip, entry);
          log.warn('review:login-failed', { ip });
          send(res, 401, loginPage('That key was not recognised.'));
          return;
        }
        loginFailures.delete(ip);
        const id = startSession(outcome.caller);
        log.info('review:login', { caller: outcome.caller.id, method: 'test-key' });
        redirect(res, '/review', { 'Set-Cookie': cookieFor(req, id, Math.floor(sessionMs / 1000)) });
        return;
      }

      const current = sessionOf(req);

      if (!current) {
        if (method === 'GET') {
          send(res, path === '/review' ? 200 : 401, loginPage(undefined, mode));
        } else {
          send(res, 401, loginPage('Your session has ended. Sign in again.', mode));
        }
        return;
      }
      const { id: sessionId, session } = current;

      // Keep the browser's cookie in step with the session. It lasts for the
      // idle limit from this request, and never past the hard limit. Without
      // this the cookie would lapse a fixed time after sign-in, however busy
      // the person was. Signing out replaces this header with one that clears it.
      const remainingMs = Math.min(sessionMs, session.started + sessionMaxMs - Date.now());
      res.setHeader('Set-Cookie', cookieFor(req, sessionId, Math.max(1, Math.floor(remainingMs / 1000))));

      if (method === 'GET' && path === '/review') {
        await showQueue(res, session, FLASHES[url.searchParams.get('done') ?? '']);
        return;
      }

      if (method === 'GET' && path === '/review/browse') {
        showBrowse(res, session, url.searchParams.get('path'));
        return;
      }

      if (method === 'GET' && path === '/review/doc') {
        showDocument(res, session, url.searchParams.get('path'));
        return;
      }

      if (method === 'GET' && path === '/review/new-folder') {
        const parent = creatableParent(session.caller, url.searchParams.get('parent'));
        if (!parent) {
          send(res, 404, messagePage(chromeFor(session), 'Folder not found', 'There is no folder here that you can add to.'));
          return;
        }
        send(res, 200, newFolderPage(chromeFor(session), parent, guideFile, { name: '', purpose: '' }));
        return;
      }

      if (method === 'GET' && path === '/review/change') {
        const rootName = url.searchParams.get('root') ?? '';
        const branch = url.searchParams.get('branch') ?? '';
        const view = Object.hasOwn(roots, rootName) ? await buildView(session.caller, rootName, branch) : null;
        if (!view) {
          send(res, 404, messagePage(chromeFor(session), 'Change not found', 'It may already have been approved or rejected, or it is not yours to review.'));
          return;
        }
        log.info('review:viewed', { caller: session.caller.id, branch, file: view.item.file });
        send(res, 200, changePage(chromeFor(session), view));
        return;
      }

      if (method !== 'POST') {
        send(res, 404, messagePage(chromeFor(session), 'Page not found', 'There is nothing at this address.'));
        return;
      }

      // Every remaining route changes something, so it needs the CSRF token.
      const form = await readForm(req);
      if (!form || !safeEqual(form.get('csrf') ?? '', session.csrf)) {
        log.warn('review:csrf-rejected', { caller: session.caller.id, path });
        send(res, 403, messagePage(chromeFor(session), 'Request refused', 'The page was out of date. Go back, reload it and try again.'));
        return;
      }

      if (path === '/review/logout') {
        sessions.delete(sessionId);
        log.info('review:logout', { caller: session.caller.id });
        const note = workAccount
          ? 'You have signed out of the review page. You are still signed in to your work account in this browser.'
          : 'You have signed out.';
        send(res, 200, loginPage(undefined, mode, note), { 'Set-Cookie': cookieFor(req, '', 0) });
        return;
      }

      if (path === '/review/new-folder') {
        const parent = creatableParent(session.caller, form.get('parent'));
        if (!parent) {
          send(res, 404, messagePage(chromeFor(session), 'Folder not found', 'There is no folder here that you can add to.'));
          return;
        }
        const values = { name: form.get('name') ?? '', purpose: form.get('purpose') ?? '' };
        try {
          const result = await proposeNewFolder(ctxFor(session.caller), { parent, ...values }, guideFile);
          log.info('review:folder-proposed', { caller: session.caller.id, folder: result.folder, branch: result.branch });
          redirect(res, '/review?done=proposed');
        } catch (err) {
          if (!(err instanceof ValidationError)) throw err;
          send(res, 400, newFolderPage(chromeFor(session, { kind: 'err', text: err.message }), parent, guideFile, values));
        }
        return;
      }

      if (path === '/review/approve' || path === '/review/reject') {
        const rootName = form.get('root') ?? '';
        const branch = form.get('branch') ?? '';
        const view = Object.hasOwn(roots, rootName) ? await buildView(session.caller, rootName, branch) : null;
        if (!view) {
          send(res, 404, messagePage(chromeFor(session), 'Change not found', 'It may already have been approved or rejected, or it is not yours to review.'));
          return;
        }
        const who = session.caller.id;
        const base = { caller: who, branch, file: view.item.file };

        if (path === '/review/reject') {
          const reason = (form.get('reason') ?? '').trim().slice(0, 500);
          if (!view.canDecide) {
            send(res, 403, changePage(chromeFor(session, { kind: 'err', text: 'You cannot reject this change.' }), view));
            return;
          }
          if (!reason) {
            send(res, 400, changePage(chromeFor(session, { kind: 'err', text: 'Give a reason so the person who asked knows what to change.' }), view));
            return;
          }
          await handleProposalReject({ branch, reason, root: rootName }, ctxFor(session.caller));
          insertDecision.run(new Date().toISOString(), rootName, branch, view.item.file, view.item.proposer, who, 'rejected', reason);
          log.info('review:rejected', { ...base, reason });
          redirect(res, '/review?done=rejected');
          return;
        }

        if (view.blockers.length > 0) {
          log.warn('review:approve-blocked', { ...base, blockers: view.blockers });
          send(res, 403, changePage(chromeFor(session), view));
          return;
        }
        if (view.needsAck && form.get('ack') !== '1') {
          send(res, 400, changePage(chromeFor(session, { kind: 'err', text: 'Read the warnings and tick the box before you approve.' }), view));
          return;
        }
        const note = (form.get('note') ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
        const subject = `[${getProductName()}] Approve proposal: ${branch}`;
        await handleProposalApprove(
          { branch, root: rootName, message: note ? `${subject}\n\n${note}` : subject },
          ctxFor(session.caller),
        );
        insertDecision.run(new Date().toISOString(), rootName, branch, view.item.file, view.item.proposer, who, 'approved', note || null);
        log.info('review:approved', base);
        redirect(res, '/review?done=approved');
        return;
      }

      send(res, 404, messagePage(chromeFor(session), 'Page not found', 'There is nothing at this address.'));
    } catch (err) {
      const current = sessionOf(req);
      const chrome = current ? chromeFor(current.session) : {};
      const who = current ? { caller: current.session.caller.id } : {};
      if (err instanceof EnquireError) {
        log.warn('review:refused', { ...who, path, code: err.code, message: err.message });
        send(res, 409, messagePage(chrome, 'That did not work', err.message));
        return;
      }
      log.error('review:error', { ...who, path, error: String(err) });
      send(res, 500, messagePage(chrome, 'Something went wrong', 'The change was not made. Try again, and tell whoever runs this service if it keeps happening.'));
    }
  };
}
