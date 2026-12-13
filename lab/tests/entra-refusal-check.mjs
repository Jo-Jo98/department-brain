// Refusal check for the work-account modes, against the running lab server.
//
// The other checks use fixed lab keys. This one signs people and AI tools in with
// tokens, the way Microsoft Entra ID does, and checks what the server REFUSES:
// a person with no role, a token meant for another app, an AI tool that is not on
// the allowed list, a token without the permission, a token without the person's ID,
// and a person approving their own change under a different username.
//
// The tokens come from a stand-in sign-in service (tests/standin-idp.mjs), because a
// real tenant will not issue a bad token on request. A pass here proves what the
// server does with each token. It proves nothing about a real tenant's configuration.
//
// Start the server first:
//   PRECHECK=1 CONFIG=en-quire.standin.config.yaml sh tests/start-entra.sh
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { connectWith, call } from './mcp.mjs';
import { startStandIn } from './standin-idp.mjs';

const LAB = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const BASE = 'http://127.0.0.1:3199';
const out = [];
let failed = 0;

function check(label, ok, detail = '') {
  if (!ok) failed++;
  out.push({ label, ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
}

// Invented people. Object IDs are built here so no ID-shaped text sits in this file.
const oid = (digit) => `${String(digit).repeat(8)}-0000-4000-8000-${String(digit).repeat(12)}`;
const alex = { oid: oid(1), username: 'alex@example.com', roles: ['sales-manager'] };
// The same person after a rename: same ID, new username.
const alexRenamed = { ...alex, username: 'alex.renamed@example.com' };
// A different person who has been given Alex's old username.
const sam = { oid: oid(2), username: 'alex@example.com', roles: ['sales-manager'] };
const rep = { oid: oid(3), username: 'rep@example.com', roles: ['sales-rep'] };
const hr = { oid: oid(4), username: 'hr@example.com', roles: ['hr'] };
const nobody = { oid: oid(5), username: 'nobody@example.com', roles: [] };

const idp = await startStandIn();

/** Open the AI-tool door with a token and report how the server answered. */
async function door(token) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'refusal-check', version: '0' } },
    }),
  });
  const text = await res.text();
  let reason = '';
  try { reason = JSON.parse(text).reason ?? ''; } catch { /* a successful answer is not plain JSON */ }
  return { status: res.status, reason, challenge: res.headers.get('www-authenticate') ?? '' };
}
const refused = (r, status, reason) => r.status === status && r.reason === reason;
const said = (r) => `status ${r.status}${r.reason ? `, ${r.reason}` : ''}`;

async function page(path, { cookie, form } = {}) {
  const res = await fetch(BASE + path, {
    method: form ? 'POST' : 'GET',
    redirect: 'manual',
    headers: { ...(cookie ? { cookie } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  return { status: res.status, text: await res.text(), location: res.headers.get('location'), cookies: res.headers.getSetCookie() };
}

/** Sign a person in to the review page, the way a browser would, through the stand-in. */
async function signIn(person, change = {}) {
  const start = await page('/review/signin');
  const to = new URL(start.location);
  const binder = start.cookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('dbr_signin='));
  const code = idp.authorize(person, { nonce: to.searchParams.get('nonce'), challenge: to.searchParams.get('code_challenge'), change });
  const back = await page(`/review/callback?state=${encodeURIComponent(to.searchParams.get('state'))}&code=${code}`, { cookie: binder });
  const cookie = back.cookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('dbr_session=') && c.length > 'dbr_session='.length);
  if (!cookie) return { status: back.status, text: back.text };
  const queue = await page('/review', { cookie });
  return { status: back.status, text: back.text, cookie, csrf: /name="csrf" value="([0-9a-f]+)"/.exec(queue.text)?.[1], queue: queue.text };
}

const etagOf = (json) => JSON.stringify(json).match(/"etag":"([^"]+)"/)?.[1];
async function propose(client, file, section, content, message) {
  const read = await call(client, 'doc_read', { file });
  const r = await call(client, 'doc_append_section', { file, section, content, if_match: etagOf(read.json), mode: 'propose', message });
  if (r.isError) throw new Error(`propose failed: ${r.text}`);
  return r.json.branch;
}
const changeUrl = (branch) => `/review/change?root=brain&branch=${encodeURIComponent(branch)}`;
const git = (...args) => execFileSync('git', ['-C', `${LAB}/brain`, ...args], { encoding: 'utf-8' }).trim();
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  console.log('--- the AI-tool door: who is let in ---');
  const none = await door(null);
  check('no token is refused and told where to sign in', none.status === 401 && none.challenge.includes('resource_metadata='), said(none));
  const key = await door('sk-lab-rep-0000000000000000000000000000000001');
  check('a fixed lab key is refused', key.status === 401, said(key));
  const good = await door(idp.accessToken(rep));
  check('a registered AI tool acting for a sales rep is let in', good.status === 200, said(good));

  console.log('\n--- the AI-tool door: what is refused ---');
  const r1 = await door(idp.accessToken(nobody));
  check('a person with no role is refused', refused(r1, 403, 'no_grants'), said(r1));
  const r2 = await door(idp.accessToken(rep, { aud: 'api://some-other-app' }));
  check('a token meant for another app is refused', refused(r2, 401, 'invalid_token'), said(r2));
  const r3 = await door(idp.accessToken(rep, { azp: oid(7) })); // an app ID the server has never heard of
  check('an AI tool that is not on the allowed list is refused', refused(r3, 403, 'client_not_allowed'), said(r3));
  const r4 = await door(idp.accessToken(rep, { azp: undefined }));
  check('a token that does not say which app asked is refused', refused(r4, 403, 'client_not_allowed'), said(r4));
  const r5 = await door(idp.accessToken(rep, { scp: 'some.other.permission' }));
  check('a token without the brain permission is refused', refused(r5, 403, 'insufficient_scope'), said(r5));
  const r6 = await door(idp.accessToken(rep, { scp: undefined }));
  check('a token with no permission at all is refused', refused(r6, 403, 'insufficient_scope'), said(r6));
  const r7 = await door(idp.accessToken(rep, { oid: undefined }));
  check('a token without the person\'s ID is refused, with no fallback to another value', refused(r7, 401, 'missing_subject_claim'), said(r7));
  const r8 = await door(idp.accessToken(rep, {}, { expiresIn: -60 }));
  check('an expired token is refused', refused(r8, 401, 'invalid_token'), said(r8));
  const r9 = await door(idp.accessToken(rep, {}, { wrongKey: true }));
  check('a token signed with a key the server does not trust is refused', refused(r9, 401, 'invalid_token'), said(r9));
  const r10 = await door(idp.accessToken(rep, {}, { issuer: 'http://127.0.0.1:3198/another-tenant/v2.0' }));
  check('a token from another tenant is refused', refused(r10, 401, 'invalid_token'), said(r10));

  console.log('\n--- a sales rep\'s AI tool: only the rep\'s folders ---');
  const repTool = await connectWith(idp.accessToken(rep), 'rep-tool');
  const playbook = await call(repTool, 'doc_read', { file: 'brain/sales/playbooks/discovery-call.md' });
  check('the rep\'s tool reads a playbook', !playbook.isError);
  const pricing = await call(repTool, 'doc_read', { file: 'brain/sales/pricing/discount-policy.md' });
  check('the rep\'s tool cannot read pricing', pricing.isError && !pricing.text.includes('ZEBRAFLOOR'), pricing.text.replace(/\s+/g, ' ').slice(0, 60));
  const salary = await call(repTool, 'doc_read', { file: 'brain/hr/salary-bands.md' });
  check('the rep\'s tool cannot read HR', salary.isError && !salary.text.includes('QUOKKABAND'));
  const search = await call(repTool, 'doc_search', { query: 'ZEBRAFLOOR', scope: 'brain/sales/playbooks' });
  check('searching for the pricing marker word finds nothing', !search.text.includes('discount-policy'));
  const wide = await call(repTool, 'doc_search', { query: 'ZEBRAFLOOR', scope: 'brain' });
  check('the rep\'s tool cannot search the whole brain', wide.isError && !wide.text.includes('ZEBRAFLOOR'));
  const tools = (await repTool.listTools()).tools.map((t) => t.name);
  check('the tool is not offered approve or reject', !tools.includes('doc_proposal_approve') && !tools.includes('doc_proposal_reject'));

  console.log('\n--- changes asked for through the AI-tool door ---');
  const alexTool = await connectWith(idp.accessToken(alex), 'alex-tool');
  const hrTool = await connectWith(idp.accessToken(hr), 'hr-tool');
  const alexChange = await propose(alexTool, 'brain/sales/playbooks/discovery-call.md', 'Qualifying', 'Ask who signs the contract.', 'Manager edit');
  await pause(1100); // change names have one-second resolution
  const hrChange = await propose(hrTool, 'brain/hr/salary-bands.md', 'Sales', 'Bands are reviewed every March.', 'Add the review month');
  check('the change is filed under the person\'s ID, not their username', alexChange.includes(alex.oid) && !alexChange.includes('alex@'), alexChange.split('/')[1]);

  console.log('\n--- the review page: who is refused ---');
  const noRole = await signIn(nobody);
  check('a person with no role cannot sign in to the review page', noRole.status === 403 && !noRole.cookie && noRole.text.includes('you have not been given access'), `status ${noRole.status}`);
  const noId = await signIn(sam, { oid: undefined });
  check('a sign-in without the person\'s ID is refused', noId.status === 401 && !noId.cookie, `status ${noId.status}`);

  console.log('\n--- nobody approves their own change, whatever name they sign in with ---');
  const same = await signIn(alexRenamed);
  check('the same person signs in under a new username', !!same.cookie && same.queue.includes('alex.renamed@example.com'));
  check('they see the change as their own, with nothing waiting for them to approve',
    same.queue.includes('Your changes, waiting for someone else') && same.queue.includes('Nothing is waiting for you.'));
  const ownPage = await page(changeUrl(alexChange), { cookie: same.cookie });
  check('the page says someone else has to approve it', ownPage.text.includes('You asked for this change, so someone else has to approve it.'));
  const own = await page('/review/approve', { cookie: same.cookie, form: { csrf: same.csrf, root: 'brain', branch: alexChange } });
  check('approving it is refused', own.status === 403, `status ${own.status}`);
  check('the document did not change', !fs.readFileSync(`${LAB}/brain/sales/playbooks/discovery-call.md`, 'utf-8').includes('Ask who signs the contract.'));

  console.log('\n--- a second person approves, even with the first person\'s old username ---');
  const other = await signIn(sam);
  check('a different person with the same username signs in', !!other.cookie);
  check('the change is waiting for them, not listed as their own', other.queue.includes('brain/sales/playbooks/discovery-call.md') && !other.queue.includes('Your changes, waiting for someone else'));
  check('they do not see the HR change', !other.queue.includes('hr/salary-bands'));
  const hrView = await page(changeUrl(hrChange), { cookie: other.cookie });
  check('opening the HR change by its address shows nothing', hrView.status === 404, `status ${hrView.status}`);
  const before = git('rev-parse', 'main');
  const approve = await page('/review/approve', { cookie: other.cookie, form: { csrf: other.csrf, root: 'brain', branch: alexChange, note: 'Agreed' } });
  check('they approve it', approve.status === 303 && approve.location === '/review?done=approved', `status ${approve.status}`);
  check('the document changed', git('rev-parse', 'main') !== before && fs.readFileSync(`${LAB}/brain/sales/playbooks/discovery-call.md`, 'utf-8').includes('Ask who signs the contract.'));
  const msg = git('log', '-1', '--format=%B', 'main');
  const record = msg.split('\n').filter((l) => /^(Approved|Proposed)-by:/.test(l));
  check('history records both people by ID, with the name beside it',
    record.some((l) => l.startsWith(`Approved-by: ${sam.oid} (`)) && record.some((l) => l.startsWith(`Proposed-by: ${alex.oid} (`)),
    record.join(' | '));

  console.log('\n--- the log names the caller by ID on every line ---');
  const log = fs.readFileSync(`${LAB}/logs/combined.log`, 'utf-8').split('\n').filter((l) => l.includes('tool:start'));
  const named = log.filter((l) => /"caller":"[0-9a-f-]{36}"/.test(l));
  check('every tool call in the log carries the caller\'s ID', log.length > 0 && named.length === log.length, `${named.length} of ${log.length}`);
  const refusedLog = fs.readFileSync(`${LAB}/logs/combined.log`, 'utf-8');
  check('the refused AI tool is in the log', refusedLog.includes('auth:client-refused'));

  await repTool.close();
  await alexTool.close();
  await hrTool.close();
} finally {
  await idp.close();
}

console.log(`\n=== ${out.length} refusal checks, ${failed} failed ===`);
fs.mkdirSync(`${LAB}/evidence`, { recursive: true });
fs.writeFileSync(`${LAB}/evidence/entra-refusal-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, JSON.stringify(out, null, 2));
process.exit(failed ? 1 : 0);
