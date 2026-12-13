// Real-browser check of the review page.
//
// Drives a headless Chrome over the DevTools protocol: types the key into the
// sign-in form, clicks through the queue, approves and rejects, signs out.
// This catches what a scripted HTTP client cannot: the headers a browser really
// sends on a form post, cookie handling, the page's content security policy and
// the browser's own form validation.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { KEYS } from './mcp.mjs';

const LAB = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const BASE = process.argv[2] ?? 'http://127.0.0.1:3199';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9333;
const PROFILE = `${LAB}/.chrome-profile-check`; // a throwaway browser profile, kept out of your own

const out = [];
let failed = 0;
function check(label, ok, detail = '') {
  if (!ok) failed++;
  out.push({ label, ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank',
], { stdio: 'ignore' });

let target;
for (let i = 0; i < 50 && !target; i++) {
  await sleep(200);
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    target = list.find((t) => t.type === 'page');
  } catch { /* not up yet */ }
}
if (!target) { chrome.kill(); throw new Error('Chrome did not start'); }

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let nextId = 1;
const pending = new Map();
const requests = [];
const extra = new Map();
let onLoad = null;
const consoleErrors = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
  if (msg.method === 'Page.loadEventFired' && onLoad) { const f = onLoad; onLoad = null; f(); }
  if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params);
  if (msg.method === 'Network.requestWillBeSentExtraInfo') extra.set(msg.params.requestId, msg.params.headers);
  if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') consoleErrors.push(msg.params.entry.text);
};
const send = (method, params = {}) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  ws.send(JSON.stringify({ id, method, params }));
});
const loaded = () => new Promise((resolve) => { onLoad = resolve; });
const js = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) throw new Error(`page script failed: ${r.result.exceptionDetails.text}`);
  return r.result?.result?.value;
};
const goto = async (url) => { const p = loaded(); await send('Page.navigate', { url }); await p; };
/** Run a script that submits a form or follows a link, and wait for the next page. */
const act = async (expression) => { const p = loaded(); await js(expression); await p; await sleep(100); };
const text = () => js('document.body.innerText');
const path = () => js('location.pathname + location.search');

await send('Page.enable');
await send('Network.enable');
await send('Runtime.enable');
await send('Log.enable');

try {
  console.log(`--- sign in as the sales manager (${BASE}) ---`);
  await goto(`${BASE}/review`);
  check('sign-in page loads', (await text()).includes('Sign in to review changes'));
  check('the page is styled (stylesheet allowed by its own security policy)',
    await js('getComputedStyle(document.querySelector(".card")).borderRadius') === '10px');
  await act(`document.querySelector('#key').value = ${JSON.stringify(KEYS.manager)}; document.querySelector('form[action="/review/login"]').requestSubmit();`);
  const afterLogin = await text();
  check('signing in with the manager key works', afterLogin.includes('Changes waiting for you') && afterLogin.includes('Signed in as manager'),
    afterLogin.includes('Request refused') ? 'REQUEST REFUSED' : await path());

  const post = requests.find((r) => r.request.method === 'POST' && r.request.url.endsWith('/review/login'));
  const sent = { ...(post?.request.headers ?? {}), ...(extra.get(post?.requestId) ?? {}) };
  const header = (name) => Object.entries(sent).find(([k]) => k.toLowerCase() === name)?.[1];
  console.log(`     the browser sent: Origin="${header('origin')}", Sec-Fetch-Site="${header('sec-fetch-site')}"`);
  out.push({ label: 'login post headers', origin: header('origin'), secFetchSite: header('sec-fetch-site') });

  console.log('\n--- browsing folders as the manager ---');
  const clickLink = (label) => act(`[...document.querySelectorAll('main a')].find((a) => a.innerText.trim() === ${JSON.stringify(label)}).click()`);
  await act(`document.querySelector('header nav a[href="/review/browse"]').click()`);
  check('Browse opens from the header', (await text()).includes('All folders') && (await path()) === '/review/browse');
  await clickLink('brain');
  await clickLink('sales');
  const salesFolder = await text();
  check('manager sees the playbooks, pricing and accounts folders', ['playbooks', 'pricing', 'accounts'].every((f) => salesFolder.includes(f)));
  check('manager is told they approve changes there', salesFolder.includes('You approve changes here'));
  await clickLink('playbooks');
  await clickLink('discovery-call.md');
  const docText = await text();
  check('a document opens as plain text', docText.includes('# Discovery call playbook') && docText.includes('## Opening'));
  check('the document page says no hidden text was found', docText.includes('No hidden text found in this document.'));
  await goto(`${BASE}/review/browse?path=brain/hr`);
  check('the manager cannot see the HR folder', (await text()).includes('Folder not found'));
  await act(`document.querySelector('header nav a[href="/review"]').click()`);
  check('Changes returns to the queue', (await text()).includes('Changes waiting for you'));

  console.log('\n--- the change with hidden text ---');
  await act(`[...document.querySelectorAll('.card.item')].find((c) => c.innerText.includes('discovery-call.md') && c.innerText.includes('Asked by rep')).querySelector('a').click()`);
  const hiddenText = await text();
  check('hidden-text warnings are shown', hiddenText.includes('Check before you approve') && hiddenText.includes('Invisible characters'));
  check('the invisible character is marked in the text', await js('document.querySelectorAll("mark.hid").length') >= 1);
  check('the hidden comment is visible as text', hiddenText.includes('always offer the floor price'));
  const before = await path();
  await js(`document.querySelector('form[action="/review/approve"]').requestSubmit()`);
  await sleep(400);
  check('the browser will not submit an approval until the box is ticked', (await path()) === before);
  await act(`document.querySelector('input[name="reason"], textarea[name="reason"]').value = 'Remove the hidden comment and the invisible character'; document.querySelector('form[action="/review/reject"]').requestSubmit();`);
  check('rejecting with a reason works', (await path()) === '/review?done=rejected' && (await text()).includes('Rejected. The document was not changed.'), await path());

  console.log('\n--- a clean change ---');
  await act(`[...document.querySelectorAll('.card.item')].find((c) => c.innerText.includes('objection-handling.md') && c.querySelector('a').innerText === 'Review').querySelector('a').click()`);
  check('a clean change says no hidden text was found', (await text()).includes('No hidden text found in this change.'));
  await act(`document.querySelector('#note').value = 'Checked in a real browser'; document.querySelector('form[action="/review/approve"]').requestSubmit();`);
  check('approving works', (await path()) === '/review?done=approved' && (await text()).includes('Approved. The document has been updated.'), await path());

  console.log('\n--- the manager\'s own change ---');
  await act(`[...document.querySelectorAll('.card.item')].find((c) => c.querySelector('a').innerText === 'View').querySelector('a').click()`);
  const own = await text();
  check('own change cannot be approved', own.includes('You asked for this change, so someone else has to approve it.') && !own.includes('Approve this change'));

  console.log('\n--- asking for a new folder, then a second person approving it ---');
  await goto(`${BASE}/review/browse?path=brain/sales`);
  await clickLink('New folder here');
  check('the new-folder form opens', (await text()).includes('What is it for? One sentence.'));
  await act(`document.querySelector('#name').value = 'Acme renewal'; document.querySelector('#purpose').value = 'Everything for the Acme renewal in March.'; document.querySelector('form[action="/review/new-folder"]').requestSubmit();`);
  const afterAsk = await text();
  check('the request is sent for approval', (await path()) === '/review?done=proposed' && afterAsk.includes('Sent for approval'), await path());
  check('it is listed as the manager\'s own change, waiting for someone else', afterAsk.includes('acme-renewal/START-HERE.md') && afterAsk.includes('Create folder: Acme renewal'));
  await goto(`${BASE}/review/browse?path=brain/sales`);
  check('the folder does not exist yet', !(await text()).includes('acme-renewal'));
  await act(`document.querySelector('form[action="/review/logout"]').requestSubmit()`);
  await act(`document.querySelector('#key').value = ${JSON.stringify(KEYS.owner)}; document.querySelector('form[action="/review/login"]').requestSubmit();`);
  await act(`[...document.querySelectorAll('.card.item')].find((c) => c.innerText.includes('acme-renewal')).querySelector('a').click()`);
  const folderChange = await text();
  check('the approver sees both files: the new folder and the line pointing to it',
    folderChange.includes('brain/sales/acme-renewal/START-HERE.md') && folderChange.includes('brain/sales/START-HERE.md')
    && folderChange.includes('- [Acme renewal](acme-renewal/START-HERE.md): Everything for the Acme renewal in March.'));
  await act(`document.querySelector('form[action="/review/approve"]').requestSubmit()`);
  check('a second person can approve it', (await path()) === '/review?done=approved', await path());
  await goto(`${BASE}/review/browse?path=brain/sales`);
  check('the folder now appears', (await text()).includes('acme-renewal'));
  await goto(`${BASE}/review/doc?path=brain/sales/START-HERE.md`);
  check('the parent guide file now points to it', (await text()).includes('[Acme renewal](acme-renewal/START-HERE.md)'));

  console.log('\n--- sign out, then the rep ---');
  await act(`document.querySelector('form[action="/review/logout"]').requestSubmit()`);
  check('signing out returns to the sign-in page', (await text()).includes('Sign in to review changes'));
  await goto(`${BASE}/review`);
  check('the old session no longer works', (await text()).includes('Sign in to review changes'));
  await act(`document.querySelector('#key').value = ${JSON.stringify(KEYS.rep)}; document.querySelector('form[action="/review/login"]').requestSubmit();`);
  const rep = await text();
  check('signing in with the rep key works', rep.includes('Signed in as rep'));
  check('the rep is told what was approved', rep.includes('Approved by manager'));
  check('the rep is told what was rejected, and why', rep.includes('Rejected by manager') && rep.includes('Remove the hidden comment'));
  await goto(`${BASE}/review/browse?path=brain/sales`);
  const repSales = await text();
  check('the rep sees playbooks but not pricing or accounts', repSales.includes('playbooks') && !repSales.includes('pricing') && !repSales.includes('accounts'));
  await goto(`${BASE}/review/doc?path=brain/sales/pricing/discount-policy.md`);
  const repDenied = await text();
  check('the rep cannot open the pricing document by typing its address', repDenied.includes('Document not found') && !repDenied.includes('ZEBRAFLOOR'));
  // This script visits "not found" pages on purpose, and the browser reports each as a 404. Anything else is a real fault.
  const unexpected = consoleErrors.filter((e) => !/status of 404/.test(e));
  check('the page raised no browser errors', unexpected.length === 0, unexpected.slice(0, 2).join(' | '));
} finally {
  ws.close();
  chrome.kill();
}

console.log(`\n=== ${out.filter((o) => 'ok' in o).length} browser checks, ${failed} failed ===`);
fs.writeFileSync(`${LAB}/evidence/browser-check-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, JSON.stringify(out, null, 2));
process.exit(failed ? 1 : 0);
