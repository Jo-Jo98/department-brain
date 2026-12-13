// Copyright (c) 2026 Department Brain contributors. MIT License — see LICENSE
/**
 * HTML for the review page. Server-rendered, no scripts.
 *
 * Every value that reaches the page passes through esc(). Document text is
 * written by proposers and must be treated as hostile: it is shown as raw
 * text, never interpreted as HTML or markdown.
 */
import { revealHidden, type Finding } from './hidden-text.js';
import type { DiffFile, DiffRow } from './unified-diff.js';

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (value: unknown): string => String(value ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

export interface QueueItem {
  root: string;
  branch: string;
  file: string;
  /** The id of the person who asked. This is what every rule compares. */
  proposer: string;
  /** Their name from a verified sign-in, when known. For display only. */
  proposerName?: string;
  created: string;
  operation: string;
  target: string;
  note: string;
  summary: string;
}

export interface Decision {
  decided_at: string;
  file: string;
  proposer: string;
  decided_by: string;
  decision: 'approved' | 'rejected';
  note: string | null;
  /** Names from verified sign-ins, when known. For display only. */
  proposer_name?: string;
  decided_by_name?: string;
}

/** A person in a list: their name when one is known, otherwise their id. */
const person = (id: string, name?: string): string => esc(name || id);

/** A person where it matters exactly who: the name, and the id it stands for. */
const personWithId = (id: string, name?: string): string =>
  name && name !== id ? `${esc(name)} <span class="muted">(ID ${esc(id)})</span>` : esc(id);

export interface Flash {
  kind: 'ok' | 'err';
  text: string;
}

export interface Chrome {
  who?: string;
  csrf?: string;
  flash?: Flash;
  /** Which top-level section is showing, for the header links. */
  section?: 'changes' | 'browse';
}

export const CSS = `
:root {
  --bg: #f6f6f4; --panel: #ffffff; --ink: #1c1c1a; --muted: #62625d; --line: #deded9;
  --accent: #1f5fbf; --accent-ink: #ffffff;
  --add: #e3f4e6; --add-ink: #12461f; --del: #fbe6e4; --del-ink: #6e1a13;
  --warn: #fff4d6; --warn-line: #d9a514; --warn-ink: #4d3800;
  --err: #fbe6e4; --err-line: #c4372b; --ok: #e3f4e6; --ok-line: #2f8f46;
  --hid: #ffd24a; --hid-ink: #3a2a00;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #161615; --panel: #1f1f1d; --ink: #ececE7; --muted: #a2a29b; --line: #34342f;
    --accent: #7fb0f5; --accent-ink: #0d1b2e;
    --add: #17321d; --add-ink: #bfe8c8; --del: #3a1b18; --del-ink: #f3c2bc;
    --warn: #3a2f10; --warn-line: #d9a514; --warn-ink: #f6e2a6;
    --err: #3a1b18; --err-line: #e0695e; --ok: #17321d; --ok-line: #58b872;
    --hid: #d9a514; --hid-ink: #1a1300;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink);
  font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px;
  padding: 12px 20px; background: var(--panel); border-bottom: 1px solid var(--line); }
header .brand { font-weight: 600; }
header nav { display: flex; gap: 16px; flex: 1; margin-left: 12px; }
header nav a { text-decoration: none; color: var(--muted); padding: 4px 0; border-bottom: 2px solid transparent; }
header nav a.on { color: var(--ink); border-bottom-color: var(--accent); }
.crumbs { margin: 0 0 12px; overflow-wrap: anywhere; }
.crumbs span { color: var(--muted); padding: 0 4px; }
ul.tree { list-style: none; margin: 0; padding: 0; }
ul.tree li { display: flex; justify-content: space-between; align-items: baseline; gap: 12px;
  padding: 10px 4px; border-bottom: 1px solid var(--line); }
ul.tree li:last-child { border-bottom: 0; }
ul.tree a { overflow-wrap: anywhere; }
ul.tree .kind { display: inline-block; width: 1.6em; color: var(--muted); }
table.doc td.l { width: auto; }
header form { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
header .who { color: var(--muted); font-size: 14px; }
main { max-width: 1100px; margin: 0 auto; padding: 24px 16px 64px; }
h1 { font-size: 24px; margin: 0 0 16px; text-wrap: balance; overflow-wrap: anywhere; }
h2 { font-size: 18px; margin: 32px 0 12px; }
p { margin: 0 0 12px; }
a { color: var(--accent); }
.muted { color: var(--muted); }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 16px; margin: 0 0 12px; }
.card h2 { margin-top: 0; }
.card .doc { font-weight: 600; overflow-wrap: anywhere; }
.item { display: flex; justify-content: space-between; align-items: center; gap: 16px; }
.item .doc { font-weight: 600; overflow-wrap: anywhere; }
.item .meta { color: var(--muted); font-size: 14px; overflow-wrap: anywhere; }
.btn { display: inline-block; padding: 9px 16px; border-radius: 8px; border: 1px solid var(--line);
  background: var(--panel); color: var(--ink); font: inherit; cursor: pointer; text-decoration: none; white-space: nowrap; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 600; }
.btn.quiet { padding: 6px 12px; font-size: 14px; }
.flash { border-radius: 10px; padding: 12px 16px; margin: 0 0 16px; border: 1px solid; }
.flash.ok { background: var(--ok); border-color: var(--ok-line); }
.flash.err { background: var(--err); border-color: var(--err-line); }
.warnbox { background: var(--warn); border: 1px solid var(--warn-line); color: var(--warn-ink);
  border-radius: 10px; padding: 16px; margin: 0 0 16px; }
.warnbox h2 { margin: 0 0 8px; }
.warnbox ul { margin: 0; padding-left: 20px; }
.warnbox li { margin: 0 0 10px; }
.warnbox code, td code { font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; }
dl.facts { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 0; }
dl.facts dt { color: var(--muted); }
dl.facts dd { margin: 0; overflow-wrap: anywhere; }
.filehead { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; margin: 24px 0 8px; }
.filehead .path { font-weight: 600; overflow-wrap: anywhere; }
.badge { display: inline-block; white-space: nowrap; font-size: 12px; padding: 2px 8px; border-radius: 999px;
  border: 1px solid var(--line); color: var(--muted); }
.scroll { overflow-x: auto; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); }
table.diff { width: 100%; border-collapse: collapse; table-layout: fixed; min-width: 640px;
  font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
table.diff th { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line);
  font: 600 13px/1.4 system-ui, sans-serif; color: var(--muted); }
table.diff td { padding: 2px 10px; vertical-align: top; white-space: pre-wrap; overflow-wrap: anywhere; }
table.diff col.no { width: 48px; }
table.diff td.no { text-align: right; color: var(--muted); user-select: none; padding-right: 6px; }
table.diff tr.del td.l, table.diff tr.chg td.l { background: var(--del); color: var(--del-ink); }
table.diff tr.add td.r, table.diff tr.chg td.r { background: var(--add); color: var(--add-ink); }
table.diff tr.gap td { text-align: center; color: var(--muted); border-top: 1px dashed var(--line); border-bottom: 1px dashed var(--line); }
mark.hid { background: var(--hid); color: var(--hid-ink); border-radius: 3px; padding: 0 3px; font-weight: 600; }
.actions { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-top: 24px; }
.legend { display: none; font-size: 14px; margin: 0 0 6px; }
@media (max-width: 720px) {
  .actions { grid-template-columns: 1fr; }
  .item { flex-direction: column; align-items: flex-start; }
  ul.tree li { flex-direction: column; gap: 2px; }
  /* Narrow screens: one column. Removed lines sit directly above the lines
     that replace them, so the new text is never off-screen. The − and +
     marks carry the meaning without relying on colour. */
  .legend { display: block; }
  table.diff { min-width: 0; }
  table.diff colgroup, table.diff thead { display: none; }
  table.diff, table.diff tbody { display: block; }
  table.diff tr { display: grid; grid-template-columns: 40px 1fr; }
  table.diff tr.gap { display: block; }
  table.diff tr.gap td { display: block; }
  table.diff tr.ctx td:nth-child(n+3), table.diff tr.del td:nth-child(n+3) { display: none; }
  table.diff tr.add td:nth-child(-n+2) { display: none; }
  table.diff tr.del td.l::before, table.diff tr.chg td.l::before { content: "− "; font-weight: 700; }
  table.diff tr.add td.r::before, table.diff tr.chg td.r::before { content: "+ "; font-weight: 700; }
}
label { display: block; margin: 0 0 6px; font-weight: 600; }
label.check { display: flex; gap: 8px; align-items: flex-start; font-weight: 400; margin: 0 0 12px; }
input[type=text], input[type=password], textarea { width: 100%; padding: 9px 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--bg); color: var(--ink); font: inherit; margin: 0 0 12px; }
textarea { min-height: 84px; resize: vertical; }
.narrow { max-width: 420px; margin: 48px auto; }
.testnote { font-size: 14px; color: var(--muted); }
`;

function layout(title: string, chrome: Chrome, body: string, head = ''): string {
  const right = chrome.who
    ? `<form method="post" action="/review/logout"><span class="who">Signed in as ${esc(chrome.who)}</span>` +
      `<input type="hidden" name="csrf" value="${esc(chrome.csrf)}"><button class="btn quiet" type="submit">Sign out</button></form>`
    : '';
  const flash = chrome.flash ? `<div class="flash ${chrome.flash.kind}" role="status">${esc(chrome.flash.text)}</div>` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/review/style.css">
${head}</head>
<body>
<header><span class="brand">Department Brain</span>${chrome.who
    ? `<nav><a href="/review"${chrome.section === 'changes' ? ' class="on"' : ''}>Changes</a>` +
      `<a href="/review/browse"${chrome.section === 'browse' ? ' class="on"' : ''}>Browse</a></nav>`
    : ''}${right}</header>
<main>
${flash}${body}
</main>
</body>
</html>`;
}

export type SignInMode = 'key' | 'work-account';

export function loginPage(error?: string, mode: SignInMode = 'key', note?: string): string {
  const flash: Flash | undefined = error ? { kind: 'err', text: error } : note ? { kind: 'ok', text: note } : undefined;
  if (mode === 'work-account') {
    return layout('Sign in', { flash }, `
<div class="card narrow">
  <h1>Sign in to review changes</h1>
  <p><a class="btn primary" href="/review/signin">Sign in with your work account</a></p>
</div>`);
  }
  return layout('Sign in', { flash }, `
<div class="card narrow">
  <h1>Sign in to review changes</h1>
  <form method="post" action="/review/login" autocomplete="off">
    <label for="key">Access key</label>
    <input id="key" name="key" type="password" required autofocus>
    <button class="btn primary" type="submit">Sign in</button>
  </form>
  <p class="testnote">Test sign-in for local use. A work-account sign-in replaces this before real use.</p>
</div>`);
}

/**
 * Shown for an instant after a work-account sign-in. The browser arrives
 * here from the identity provider, and a strict same-site session cookie is
 * not sent on a navigation that another site started. Moving on from this
 * page is a navigation this site started, so the cookie is sent.
 */
export function signedInPage(): string {
  return layout('Signed in', {}, `
<div class="card narrow">
  <h1>You are signed in</h1>
  <p><a class="btn primary" href="/review">Continue</a></p>
</div>`, '<meta http-equiv="refresh" content="0; url=/review">\n');
}

const when = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
};

const changeHref = (i: QueueItem): string =>
  `/review/change?root=${encodeURIComponent(i.root)}&amp;branch=${encodeURIComponent(i.branch)}`;

function itemCard(i: QueueItem, action: string): string {
  const what = [i.operation, i.target].filter(Boolean).join(': ');
  return `<div class="card item">
  <div>
    <div class="doc">${esc(i.file)}</div>
    <div class="meta">Asked by ${person(i.proposer, i.proposerName)} on ${esc(when(i.created))}${what ? ` · ${esc(what)}` : ''}</div>
    ${i.note ? `<div class="meta">Note: ${esc(i.note)}</div>` : ''}
  </div>
  <a class="btn${action === 'Review' ? ' primary' : ''}" href="${changeHref(i)}">${esc(action)}</a>
</div>`;
}

export function queuePage(chrome: Chrome, waiting: QueueItem[], mine: QueueItem[], decided: Decision[]): string {
  const waitingHtml = waiting.length > 0
    ? waiting.map((i) => itemCard(i, 'Review')).join('\n')
    : '<p class="muted">Nothing is waiting for you.</p>';
  const mineHtml = mine.length > 0
    ? `<h2>Your changes, waiting for someone else</h2>\n${mine.map((i) => itemCard(i, 'View')).join('\n')}`
    : '';
  const decidedHtml = decided.length > 0
    ? `<h2>Recently decided</h2>\n${decided.map((d) => `<div class="card">
  <div class="doc">${esc(d.file)}</div>
  <div class="meta muted">${d.decision === 'approved' ? 'Approved' : 'Rejected'} by ${person(d.decided_by, d.decided_by_name)} on ${esc(when(d.decided_at))} · asked by ${person(d.proposer, d.proposer_name)}</div>
  ${d.note ? `<div class="meta">${d.decision === 'rejected' ? 'Reason' : 'Note'}: ${esc(d.note)}</div>` : ''}
</div>`).join('\n')}`
    : '';
  return layout('Changes waiting for you', { ...chrome, section: 'changes' }, `
<h1>Changes waiting for you</h1>
${waitingHtml}
${mineHtml}
${decidedHtml}`);
}

function lineHtml(text: string | undefined): string {
  if (text === undefined) return '';
  return revealHidden(text)
    .map((s) => (s.hidden ? `<mark class="hid" title="${esc(s.hidden)}">${esc(s.text)}</mark>` : esc(s.text)))
    .join('');
}

function rowHtml(r: DiffRow): string {
  if (r.kind === 'gap') return '<tr class="gap"><td colspan="4">⋯</td></tr>';
  return `<tr class="${r.kind}"><td class="no">${r.leftNo ?? ''}</td><td class="l">${lineHtml(r.left)}</td>` +
    `<td class="no">${r.rightNo ?? ''}</td><td class="r">${lineHtml(r.right)}</td></tr>`;
}

function fileHtml(root: string, f: DiffFile, maxRows: number): string {
  const path = f.newPath ?? f.oldPath ?? '(unknown)';
  const badge = f.status === 'added' ? 'New document'
    : f.status === 'deleted' ? 'Document removed'
    : f.status === 'renamed' ? `Renamed from ${root}/${f.oldPath}`
    : '';
  const head = `<div class="filehead"><span class="path">${esc(`${root}/${path}`)}</span>` +
    `${badge ? `<span class="badge">${esc(badge)}</span>` : ''}` +
    `<span class="muted">${f.added} added, ${f.removed} removed</span></div>`;
  if (f.binary) return `${head}<p class="muted">This file is not text and cannot be shown here.</p>`;
  if (f.rows.length === 0) return `${head}<p class="muted">No text changes.</p>`;
  const rows = f.rows.slice(0, maxRows).map(rowHtml).join('\n');
  return `${head}<p class="legend muted">Lines marked − are removed. Lines marked + are added.</p><div class="scroll"><table class="diff">
<colgroup><col class="no"><col><col class="no"><col></colgroup>
<thead><tr><th></th><th>Before</th><th></th><th>After</th></tr></thead>
<tbody>
${rows}
</tbody></table></div>`;
}

export interface ChangeView {
  item: QueueItem;
  files: DiffFile[];
  findings: Finding[];
  /** Plain-English reasons this person cannot approve. Empty means they can. */
  blockers: string[];
  needsAck: boolean;
  canDecide: boolean;
  truncated: boolean;
}

export const MAX_ROWS = 3000;

export function changePage(chrome: Chrome, v: ChangeView): string {
  const i = v.item;
  const what = [i.operation, i.target].filter(Boolean).join(': ');
  const facts = `<div class="card"><dl class="facts">
  <dt>Document</dt><dd>${esc(i.file)}</dd>
  <dt>Asked by</dt><dd>${personWithId(i.proposer, i.proposerName)}</dd>
  <dt>When</dt><dd>${esc(when(i.created))}</dd>
  ${what ? `<dt>What</dt><dd>${esc(what)}</dd>` : ''}
  ${i.note ? `<dt>Their note</dt><dd>${esc(i.note)}</dd>` : ''}
</dl></div>`;

  const warnings = warningsHtml(v.findings, 'Check before you approve', 'No hidden text found in this change.');

  const blockers = v.blockers.length > 0
    ? `<div class="flash err"><strong>You cannot approve this change.</strong><br>${v.blockers.map(esc).join('<br>')}</div>`
    : '';

  let remaining = MAX_ROWS;
  const filesHtml = v.files.map((f) => {
    const html = fileHtml(i.root, f, Math.max(remaining, 0));
    remaining -= f.rows.length;
    return html;
  }).join('\n');
  const truncated = v.truncated
    ? '<div class="flash err">This change is too large to show in full here, so it cannot be approved on this page.</div>'
    : '';

  const hidden = `<input type="hidden" name="csrf" value="${esc(chrome.csrf)}">` +
    `<input type="hidden" name="root" value="${esc(i.root)}"><input type="hidden" name="branch" value="${esc(i.branch)}">`;
  const approve = v.blockers.length === 0
    ? `<form class="card" method="post" action="/review/approve">
  <h2>Approve</h2>
  ${hidden}
  <label for="note">Note (optional)</label>
  <input id="note" name="note" type="text" maxlength="300">
  ${v.needsAck ? '<label class="check"><input type="checkbox" name="ack" value="1" required> <span>I have read the warnings above.</span></label>' : ''}
  <button class="btn primary" type="submit">Approve this change</button>
</form>`
    : '';
  const reject = v.canDecide
    ? `<form class="card" method="post" action="/review/reject">
  <h2>Reject</h2>
  ${hidden}
  <label for="reason">Reason</label>
  <textarea id="reason" name="reason" maxlength="500" required></textarea>
  <button class="btn" type="submit">Reject this change</button>
</form>`
    : '';

  return layout(`Change to ${i.file}`, { ...chrome, section: 'changes' }, `
<p><a href="/review">← All changes</a></p>
<h1>Change to ${esc(i.file)}</h1>
${facts}
${blockers}
${warnings}
${truncated}
${filesHtml}
<div class="actions">
${approve}
${reject}
</div>`);
}

function warningsHtml(findings: Finding[], heading: string, none: string): string {
  if (findings.length === 0) return `<p class="muted">${esc(none)}</p>`;
  return `<div class="warnbox"><h2>${esc(heading)}</h2><ul>
${findings.map((f) => `<li><strong>${esc(f.title)}</strong> (${f.count})<br>${esc(f.detail)}` +
    `${f.examples.length > 0 ? `<br>${f.examples.map((e) => `<code>${esc(e)}</code>`).join('<br>')}` : ''}</li>`).join('\n')}
</ul></div>`;
}

const browseHref = (path: string): string => (path ? `/review/browse?path=${encodeURIComponent(path)}` : '/review/browse');
const docHref = (path: string): string => `/review/doc?path=${encodeURIComponent(path)}`;

/** "All folders / brain / sales", each part a link except the last. */
function crumbsHtml(path: string, lastIsLink: boolean): string {
  const parts = path ? path.split('/') : [];
  const out = [parts.length === 0 && !lastIsLink ? 'All folders' : `<a href="/review/browse">All folders</a>`];
  parts.forEach((part, i) => {
    const upTo = parts.slice(0, i + 1).join('/');
    const isLast = i === parts.length - 1;
    out.push(isLast && !lastIsLink ? esc(part) : `<a href="${browseHref(upTo)}">${esc(part)}</a>`);
  });
  return `<p class="crumbs">${out.join('<span>/</span>')}</p>`;
}

export interface BrowseFolder {
  name: string;
  path: string;
  documents: number;
  /** True when the signed-in person approves changes in this folder. */
  owned: boolean;
}

export interface BrowseDocument {
  name: string;
  path: string;
  modified: string;
}

export function newFolderPage(chrome: Chrome, parent: string, guideFile: string, values: { name: string; purpose: string }): string {
  return layout('New folder', { ...chrome, section: 'browse' }, `
${crumbsHtml(parent, true)}
<h1>New folder in ${esc(parent.split('/').pop())}</h1>
<form class="card" method="post" action="/review/new-folder">
  <input type="hidden" name="csrf" value="${esc(chrome.csrf)}">
  <input type="hidden" name="parent" value="${esc(parent)}">
  <label for="name">Folder name</label>
  <input id="name" name="name" type="text" maxlength="60" required value="${esc(values.name)}">
  <label for="purpose">What is it for? One sentence.</label>
  <textarea id="purpose" name="purpose" maxlength="300" required>${esc(values.purpose)}</textarea>
  <button class="btn primary" type="submit">Send for approval</button>
</form>
<p class="muted">This asks for two things together: a new folder with its own ${esc(guideFile)}, and a line in ${esc(parent)}/${esc(guideFile)} that points to it, so AI tools know the folder exists and what it is for. Nothing changes until someone else approves it.</p>`);
}

export function browsePage(chrome: Chrome, path: string, folders: BrowseFolder[], documents: BrowseDocument[], canCreate = false): string {
  const folderRows = folders.map((f) => `<li><span><span class="kind" aria-hidden="true">▸</span>` +
    `<a href="${browseHref(f.path)}">${esc(f.name)}</a>${f.owned ? ' <span class="badge">You approve changes here</span>' : ''}</span>` +
    `<span class="muted">${f.documents} ${f.documents === 1 ? 'document' : 'documents'}</span></li>`).join('\n');
  const docRows = documents.map((d) => `<li><span><span class="kind" aria-hidden="true">·</span>` +
    `<a href="${docHref(d.path)}">${esc(d.name)}</a></span><span class="muted">changed ${esc(when(d.modified))}</span></li>`).join('\n');
  const empty = folders.length === 0 && documents.length === 0
    ? '<p class="muted">There is nothing here that you can see.</p>'
    : '';
  return layout(path ? `Folder ${path}` : 'All folders', { ...chrome, section: 'browse' }, `
${crumbsHtml(path, false)}
<h1>${path ? esc(path.split('/').pop()) : 'All folders'}</h1>
${empty}
${folders.length + documents.length > 0 ? `<div class="card"><ul class="tree">
${folderRows}
${docRows}
</ul></div>` : ''}
${canCreate ? `<p><a class="btn" href="/review/new-folder?parent=${encodeURIComponent(path)}">New folder here</a></p>` : ''}
<p class="muted">You see only the folders you have been given. To change a document, ask your AI tool: the change then comes here for approval.</p>`);
}

export interface DocumentView {
  path: string;
  lines: string[];
  modified: string;
  findings: Finding[];
  truncated: boolean;
}

export const MAX_DOC_LINES = 5000;

export function documentPage(chrome: Chrome, v: DocumentView): string {
  const folder = v.path.split('/').slice(0, -1).join('/');
  const rows = v.lines.map((line, i) => `<tr><td class="no">${i + 1}</td><td class="l">${lineHtml(line)}</td></tr>`).join('\n');
  return layout(v.path, { ...chrome, section: 'browse' }, `
${crumbsHtml(folder, true)}
<h1>${esc(v.path.split('/').pop())}</h1>
<p class="muted">${esc(v.path)} · changed ${esc(when(v.modified))} · shown exactly as written, including any formatting marks</p>
${warningsHtml(v.findings, 'This document contains text a reader may not see', 'No hidden text found in this document.')}
${v.truncated ? `<div class="flash err">This document is long. Only the first ${MAX_DOC_LINES} lines are shown.</div>` : ''}
<div class="scroll"><table class="diff doc">
<colgroup><col class="no"><col></colgroup>
<tbody>
${rows}
</tbody></table></div>`);
}

export function messagePage(chrome: Chrome, title: string, text: string): string {
  return layout(title, chrome, `
<h1>${esc(title)}</h1>
<p>${esc(text)}</p>
<p><a href="/review">← All changes</a></p>`);
}
