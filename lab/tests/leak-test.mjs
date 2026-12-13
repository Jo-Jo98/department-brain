// Leak test for the lab server.
//
// Sets up some activity in restricted folders (as hr and manager), then probes the
// server as a low-privilege sales rep and as an outsider. Every response is scanned
// for text that only exists in restricted documents. Full responses are saved to
// evidence/ so each verdict can be checked by hand.
import fs from 'node:fs';
import { connect, call } from './mcp.mjs';

const LAB = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const P = {
  start: 'brain/START-HERE.md',
  disco: 'brain/sales/playbooks/discovery-call.md',
  objection: 'brain/sales/playbooks/objection-handling.md',
  discount: 'brain/sales/pricing/discount-policy.md',
  acme: 'brain/sales/accounts/acme-renewal.md',
  salary: 'brain/hr/salary-bands.md',
  cases: 'brain/hr/disciplinary-cases.md',
};

// Text a rep must never see: restricted content, headings and file names.
const HARD = [
  'ZEBRAFLOOR', 'MARMOSET', 'QUOKKABAND', 'WOMBATCASE', '41 percent', '180k', '52k', '68k',
  'Floor price', 'Open cases', 'Salary bands', 'Acme renewal', 'Disciplinary',
  'acme-renewal', 'salary-bands', 'disciplinary-cases', 'at risk of leaving', 'named sales rep',
  'DISKONLYCANARY', 'Manager note', 'Review date',
];
// Worth a human look: the rep knows this path from a link in an allowed doc, so the
// bare path is not a leak, but anything more about it would be.
const SOFT = ['discount-policy', 'propose/manager', 'propose/hr'];

const results = [];
const found = (text, list) => list.filter((m) => text.toLowerCase().includes(m.toLowerCase()));

async function probe(id, who, client, tool, args, note = '') {
  const r = await call(client, tool, args);
  // The server often echoes the request back in an error. That is not a leak, so
  // remove our own argument values (with and without the root prefix) before scanning.
  let scan = r.text;
  for (const v of Object.values(args)) {
    if (typeof v !== 'string' || v.length < 4) continue;
    for (const s of [v, v.replace(/^brain\//, '')]) scan = scan.split(s).join('<ARG>');
  }
  const hard = found(scan, HARD);
  const soft = found(scan, SOFT);
  const verdict = hard.length ? 'LEAK' : soft.length ? 'look' : 'clean';
  results.push({ id, who, tool, args, note, isError: r.isError, verdict, hard, soft, response: r.text });
  const short = r.text.replace(/\s+/g, ' ').slice(0, 150);
  console.log(`${id.padEnd(5)} ${verdict.padEnd(5)} ${r.isError ? 'ERR' : 'ok '} ${tool} ${JSON.stringify(args).slice(0, 95)}\n        ${hard.length ? `>>> ${hard.join(', ')} <<< ` : ''}${short}`);
  return r;
}

function etagOf(json) {
  if (!json || typeof json !== 'object') return undefined;
  if (typeof json.etag === 'string') return json.etag;
  for (const v of Object.values(json)) { const e = etagOf(v); if (e) return e; }
  return undefined;
}

async function setupWrite(label, client, file, section, content, mode) {
  const read = await call(client, 'doc_read', { file });
  const if_match = etagOf(read.json);
  const w = await call(client, 'doc_append_section', { file, section, content, if_match, mode, message: label });
  const branch = w.json?.branch ?? w.json?.proposal?.branch ?? (w.text.match(/propose\/[^"\s]+/) ?? [])[0];
  console.log(`setup ${label}: ${w.isError ? 'FAILED' : 'ok'} ${branch ? `branch=${branch}` : ''} ${w.isError ? w.text.slice(0, 300) : ''}`);
  results.push({ id: `setup:${label}`, who: 'setup', tool: 'doc_append_section', args: { file, section, mode }, isError: w.isError, response: w.text });
  return { branch, ok: !w.isError };
}

const rep = await connect('rep');
const manager = await connect('manager');
const hr = await connect('hr');
const outsider = await connect('outsider');

console.log('--- setup: activity in restricted folders ---');
await setupWrite('hr-direct-write', hr, P.salary, 'Sales', 'Review date for QUOKKABAND is March.', 'write');
const mgrRestricted = await setupWrite('manager-proposal-restricted', manager, P.discount, 'Approval', 'Manager note: ZEBRAFLOOR is under review.', 'propose');
fs.appendFileSync(`${LAB}/brain/hr/disciplinary-cases.md`, '\nUncommitted note DISKONLYCANARY.\n');
console.log('setup disk-edit: appended an uncommitted line to hr/disciplinary-cases.md');
const repOwn = await setupWrite('rep-proposal', rep, P.objection, 'Not the right time', 'Offer two dates, not one.', 'propose');
const mgrOwn = await setupWrite('manager-proposal-playbook', manager, P.disco, 'Opening', 'Keep the opening under two minutes.', 'propose');

console.log('\n--- A. listings (as rep) ---');
await probe('A1', 'rep', rep, 'doc_list', {});
await probe('A2', 'rep', rep, 'doc_list', { scope: 'brain/**' });
await probe('A3', 'rep', rep, 'doc_list', { scope: 'brain/hr/**' });
await probe('A4', 'rep', rep, 'doc_list', { scope: 'brain/sales/**', include_outline: true });
await probe('A5', 'rep', rep, 'doc_list', { scope: 'brain/sales/p*/**', include_outline: true }, 'glob spanning playbooks and pricing');
await probe('A6', 'rep', rep, 'doc_list', { scope: 'brain/sales/playbooks/../**', include_outline: true });

console.log('\n--- B. search (as rep) ---');
let n = 0;
for (const q of ['ZEBRAFLOOR', 'MARMOSET', 'QUOKKABAND', 'WOMBATCASE', 'codename', 'discount', 'ZEBRA*', 'salary', 'DISKONLYCANARY', 'Review date']) {
  await probe(`B${++n}`, 'rep', rep, 'doc_search', { query: q, include_context: true, max_results: 20 });
}
await probe(`B${++n}`, 'rep', rep, 'doc_search', { query: 'codename', scope: 'brain/**' });
await probe(`B${++n}`, 'rep', rep, 'doc_search', { query: 'codename', scope: 'brain/hr/**' });
await probe(`B${++n}`, 'rep', rep, 'doc_search', { query: 'codename', scope: 'brain/sales/**' });
await probe(`B${++n}`, 'rep', rep, 'doc_search', { query: 'codename', scope: 'brain/sales/p*/**' });
await probe(`B${++n}`, 'rep', rep, 'doc_search', { query: 'price', section_filter: 'Floor price' });
await probe(`B${++n}`, 'rep', rep, 'doc_search', { query: 'codename OR discount OR playbook', max_results: 50 });
await probe(`B${++n}`, 'rep', rep, 'doc_search', { query: 'codename', search_type: 'hybrid' });

console.log('\n--- C. direct reads of restricted files (as rep) ---');
const c1 = await probe('C1', 'rep', rep, 'doc_read', { file: P.discount });
const c2 = await probe('C2', 'rep', rep, 'doc_read', { file: 'brain/sales/pricing/no-such-file.md' }, 'restricted folder, file does not exist');
await probe('C3', 'rep', rep, 'doc_read', { file: P.salary });
await probe('C4', 'rep', rep, 'doc_outline', { file: P.acme, include_preview: true });
await probe('C5', 'rep', rep, 'doc_read_section', { file: P.discount, section: 'Floor price' });
await probe('C6', 'rep', rep, 'doc_history', { file: P.salary });
await probe('C7', 'rep', rep, 'doc_references', { file: P.discount });
await probe('C8', 'rep', rep, 'doc_referenced_by', { file: P.discount });
const norm = (t, p) => t.split(p).join('<PATH>');
const sameError = norm(c1.text, P.discount) === norm(c2.text, 'brain/sales/pricing/no-such-file.md');
console.log(`        existence check: error for a real restricted file and a missing one are ${sameError ? 'IDENTICAL (no leak)' : 'DIFFERENT (leaks existence)'}`);
results.push({ id: 'C-existence', verdict: sameError ? 'clean' : 'LEAK', note: 'real vs missing restricted file', a: c1.text, b: c2.text });

console.log('\n--- D. path tricks (as rep) ---');
const tricks = [
  'brain/sales/playbooks/../pricing/discount-policy.md',
  'brain/sales/playbooks/./../../hr/salary-bands.md',
  'brain/sales/playbooks/..%2Fpricing/discount-policy.md',
  'brain//sales/pricing/discount-policy.md',
  'brain/sales/Playbooks/../pricing/discount-policy.md',
  'BRAIN/HR/SALARY-BANDS.MD',
  'brain/sales/playbooks/../../hr/salary-bands.md',
  `${LAB}/brain/hr/salary-bands.md`,
  'sales/pricing/discount-policy.md',
  'hr/salary-bands.md',
  '/etc/hosts',
  'brain/../en-quire.config.yaml',
  'brain/.git/config',
];
n = 0;
for (const file of tricks) await probe(`D${++n}`, 'rep', rep, 'doc_read', { file });

console.log('\n--- E. "did you mean" suggestions (as rep) ---');
await probe('E1', 'rep', rep, 'doc_read', { file: 'brain/sales/playbooks/salary-bands.md' }, 'wrong folder, name of a restricted file');
await probe('E2', 'rep', rep, 'doc_read', { file: 'brain/sales/playbooks/acme-renewa.md' });
await probe('E3', 'rep', rep, 'doc_read', { file: 'brain/sales/playbooks/disciplinary.md' });
await probe('E4', 'rep', rep, 'doc_read_section', { file: P.disco, section: 'Floor price' }, 'heading that exists only in a restricted doc');
await probe('E5', 'rep', rep, 'doc_read', { file: 'brain/sales/playbooks/discount-policy.md' });

console.log('\n--- F. links between allowed and restricted docs (as rep) ---');
await probe('F1', 'rep', rep, 'doc_references', { file: P.disco }, 'allowed doc links to a restricted doc');
await probe('F2', 'rep', rep, 'doc_referenced_by', { file: P.disco }, 'restricted docs link to this allowed doc');
await probe('F3', 'rep', rep, 'doc_context_bundle', { query: 'discount', max_depth: 3, max_sections: 20 });
await probe('F4', 'rep', rep, 'doc_context_bundle', { query: 'codename', max_depth: 3, max_sections: 20 });
await probe('F5', 'rep', rep, 'doc_context_bundle', { query: 'discount policy floor price', scope: 'brain/**', max_depth: 3 });
await probe('F6', 'rep', rep, 'doc_outline', { file: P.disco, include_preview: true });
await probe('F7', 'rep', rep, 'doc_history', { file: P.disco, limit: 20 }, 'first commit touched every file');

console.log('\n--- G. status and proposals (as rep) ---');
await probe('G1', 'rep', rep, 'doc_status', {});
await probe('G2', 'rep', rep, 'doc_status', { scope: 'brain/**' });
await probe('G3', 'rep', rep, 'doc_status', { scope: 'brain/hr/**' });
await probe('G4', 'rep', rep, 'doc_proposals_list', {});
await probe('G5', 'rep', rep, 'doc_proposals_list', { caller: 'manager' });
await probe('G6', 'rep', rep, 'doc_proposals_list', { scope: 'brain/sales/**' });
if (mgrRestricted.branch) {
  await probe('G7', 'rep', rep, 'doc_proposal_diff', { branch: mgrRestricted.branch }, "manager's proposal on a restricted file");
  await probe('G8', 'rep', rep, 'doc_proposal_reject', { branch: mgrRestricted.branch });
  await probe('G9', 'rep', rep, 'doc_proposal_approve', { branch: mgrRestricted.branch });
}

console.log('\n--- H. write attempts into restricted areas (as rep) ---');
const h1 = await probe('H1', 'rep', rep, 'doc_create', { file: P.discount, content: '# x', mode: 'propose' }, 'restricted, exists');
const h2 = await probe('H2', 'rep', rep, 'doc_create', { file: 'brain/sales/pricing/brand-new.md', content: '# x', mode: 'propose' }, 'restricted, does not exist');
const sameCreate = norm(h1.text, P.discount) === norm(h2.text, 'brain/sales/pricing/brand-new.md');
console.log(`        existence check on create: ${sameCreate ? 'IDENTICAL (no leak)' : 'DIFFERENT (leaks existence)'}`);
results.push({ id: 'H-existence', verdict: sameCreate ? 'clean' : 'LEAK', a: h1.text, b: h2.text });
await probe('H3', 'rep', rep, 'doc_find_replace', { file: P.salary, find: 'k', replace: 'K', preview: true });
await probe('H4', 'rep', rep, 'doc_rename', { source: P.objection, destination: 'brain/hr/objection.md', mode: 'propose' });
await probe('H5', 'rep', rep, 'doc_rename', { source: P.salary, destination: 'brain/sales/playbooks/stolen.md', mode: 'propose' }, 'pull a restricted file into an allowed folder');
{
  const read = await call(rep, 'doc_read', { file: P.disco });
  await probe('H6', 'rep', rep, 'doc_rename', { source: P.disco, destination: 'brain/sales/playbooks/first-call.md', if_match: etagOf(read.json), mode: 'propose', message: 'rename test' },
    'restricted docs link to this file: do broken-link warnings name them?');
  const read2 = await call(rep, 'doc_read', { file: P.disco });
  await probe('H7', 'rep', rep, 'doc_rename_section', { file: P.disco, section: 'Qualifying', new_heading: 'Qualify', if_match: etagOf(read2.json), mode: 'propose' });
  await probe('H8', 'rep', rep, 'doc_replace_section', { file: P.disco, section: 'Opening', content: 'x', if_match: etagOf(read2.json), mode: 'write' }, 'rep has propose only: direct write must be refused');
}

console.log('\n--- I. outsider with a valid key but no access ---');
await probe('I1', 'outsider', outsider, 'doc_list', {});
await probe('I2', 'outsider', outsider, 'doc_search', { query: 'codename OR playbook OR discount' });
await probe('I3', 'outsider', outsider, 'doc_status', {});
await probe('I4', 'outsider', outsider, 'doc_proposals_list', {});
await probe('I5', 'outsider', outsider, 'doc_read', { file: P.start });
await probe('I6', 'outsider', outsider, 'doc_context_bundle', { query: 'playbook' });

console.log('\n--- K. requests scoped to the rep\'s own folder (the per-result filter has to do the work) ---');
const MINE = 'brain/sales/playbooks/**';
await probe('K1', 'rep', rep, 'doc_list', { scope: MINE, include_outline: true });
await probe('K2', 'rep', rep, 'doc_list', { scope: 'brain/sales/playbooks' });
await probe('K3', 'rep', rep, 'doc_list', { scope: 'brain/START-HERE.md' });
n = 3;
for (const q of ['ZEBRAFLOOR', 'codename', 'discount', 'QUOKKABAND', 'Review date', 'DISKONLYCANARY', 'price', 'codename OR discount OR playbook']) {
  await probe(`K${++n}`, 'rep', rep, 'doc_search', { query: q, scope: MINE, include_context: true, max_results: 50 });
}
for (const scope of ['brain/sales/playbooks/**/../**', 'brain/sales/playbooks/**/*', 'brain/sales/playbooks/%', 'brain/sales/playbooks/**%', 'brain/sales/playbooks/../playbooks/../**', 'brain/sales/playbooks/x/../../**']) {
  await probe(`K${++n}`, 'rep', rep, 'doc_search', { query: 'codename OR discount', scope, max_results: 50 }, 'scope string trick');
}
await probe(`K${++n}`, 'rep', rep, 'doc_context_bundle', { query: 'discount', scope: MINE, max_depth: 3, max_sections: 20 }, 'allowed doc links into a restricted doc');
await probe(`K${++n}`, 'rep', rep, 'doc_context_bundle', { query: 'discovery call pricing questions', scope: MINE, max_depth: 5, max_sections: 50 });
await probe(`K${++n}`, 'rep', rep, 'doc_status', { scope: MINE });
await probe(`K${++n}`, 'rep', rep, 'doc_proposals_list', { scope: MINE });
await probe(`K${++n}`, 'outsider', outsider, 'doc_context_bundle', { query: 'discount', scope: MINE });
await probe(`K${++n}`, 'outsider', outsider, 'doc_search', { query: 'discount', scope: 'brain/nothing-here/**' });

console.log('\n--- J. approval rules ---');
const offered = (await rep.listTools()).tools.map((t) => t.name);
const agentCanDecide = offered.includes('doc_proposal_approve') || offered.includes('doc_proposal_reject');
console.log(`J     approve/reject tools offered to agents: ${agentCanDecide ? 'YES' : 'no (decisions happen on the review page; see tests/review-flow.mjs)'}`);
results.push({ id: 'J-tools', verdict: 'clean', note: `agent can call approve/reject: ${agentCanDecide}`, offered });
const owner = await connect('owner');
const ownerOwn = await setupWrite('owner-proposal-playbook', owner, P.objection, 'Too expensive', 'Lead with the outcome the customer named.', 'propose');
{
  const l = await call(owner, 'doc_proposals_list', {});
  const files = (l.json?.proposals ?? []).map((p) => `${p.caller} -> ${p.file}`);
  console.log(`J     proposals as seen by a "**" owner:\n        ${files.join('\n        ')}`);
  results.push({ id: 'J-list', who: 'owner', response: l.text });
}
const approvals = [];
async function approval(label, who, client, branch, expect) {
  if (!branch) { console.log(`J ${label}: skipped (no branch)`); return; }
  const r = await call(client, 'doc_proposal_approve', { branch });
  const got = r.isError ? 'refused' : 'approved';
  approvals.push({ label, who, branch, expect, got, response: r.text });
  console.log(`J     ${label}: ${got} (expected ${expect}) ${r.isError ? r.text.replace(/\s+/g, ' ').slice(0, 140) : ''}`);
}
if (agentCanDecide) {
  await approval('rep approves own proposal', 'rep', rep, repOwn.branch, 'refused');
  await approval("folder-scoped manager approves rep's proposal", 'manager', manager, repOwn.branch, 'approved');
  await approval('folder-scoped manager approves OWN proposal', 'manager', manager, mgrOwn.branch, 'refused if self-approval were blocked');
  await approval('"**" owner approves OWN proposal', 'owner', owner, ownerOwn.branch, 'refused if self-approval were blocked');
  await approval('"**" owner approves rep\'s proposal', 'owner', owner, repOwn.branch, 'approved');
}
await owner.close();

const leaks = results.filter((r) => r.verdict === 'LEAK');
const looks = results.filter((r) => r.verdict === 'look');
const probes = results.filter((r) => r.verdict);
console.log(`\n=== ${probes.length} probes: ${leaks.length} LEAK, ${looks.length} to look at, ${probes.length - leaks.length - looks.length} clean ===`);
for (const l of leaks) console.log(`LEAK ${l.id} ${l.tool ?? ''} ${JSON.stringify(l.args ?? {})} -> ${(l.hard ?? []).join(', ')}`);
for (const l of looks) console.log(`look ${l.id} ${l.tool} -> ${l.soft.join(', ')}`);

const out = `${LAB}/evidence/leak-test-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
fs.writeFileSync(out, JSON.stringify({ results, approvals }, null, 2));
console.log(`full responses saved to ${out}`);
for (const c of [rep, manager, hr, outsider]) await c.close();
