// A rehearsal of a restore, against the running lab server in key mode.
//
// 1. Takes a backup of the running lab, encrypted with a key made for this run.
// 2. Opens it and restores it into an empty folder.
// 3. Starts a second server from the restored folder, on port 3296.
// 4. Signs in to both servers as each person and compares what they see.
//
// Nothing in the lab is changed. The backup, the key and the restored copy are
// deleted at the end. Run reset.sh, review-flow.mjs and browser-check.mjs first,
// so that there are waiting, approved and rejected changes to compare. Needs gpg.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KEYS, REPO } from './mcp.mjs';

const LAB = decodeURIComponent(new URL('..', import.meta.url).pathname).replace(/\/$/, '');
const LIVE = 'http://127.0.0.1:3199';
const COPY = 'http://127.0.0.1:3296';
const work = mkdtempSync('/tmp/brain-rehearsal-'); // short: gpg has a limit on the length of its paths
const tools = `${REPO}/scripts/backup`;
let checks = 0;
let failed = 0;
let server;

function check(label, ok, detail = '') {
  checks++;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${!ok && detail ? `: ${detail}` : ''}`);
}
const gpg = (...args) => execFileSync('gpg', ['--homedir', work, '--batch', '--quiet', ...args], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
const refs = (dir) => execFileSync('git', ['-C', dir, 'for-each-ref', '--format=%(refname) %(objectname)'], { encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** What one person sees: the queue, the folders and one document. */
async function view(base, key) {
  const res = await fetch(`${base}/review/login`, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ key }), headers: { 'sec-fetch-site': 'same-origin' },
  });
  if (res.status !== 303) return `sign-in gave ${res.status}`;
  const cookie = res.headers.get('set-cookie').split(';')[0];
  let all = '';
  for (const path of ['/review', '/review/browse?path=brain', '/review/doc?path=brain/hr/salary-bands.md', '/review/doc?path=brain/sales/playbooks/discovery-call.md']) {
    const page = await fetch(base + path, { headers: { cookie } });
    // The form token differs for each session, and a restore gives files a new date on disk.
    const text = (await page.text()).replace(/name="csrf" value="[0-9a-f]+"/g, '').replace(/changed [^<]*/g, '');
    all += `${path} ${page.status}\n${text}\n`;
  }
  return all;
}

try {
  gpg('--passphrase', '', '--quick-generate-key', 'Rehearsal <rehearsal@example.com>', 'future-default', 'default', 'never');
  writeFileSync(`${work}/public.asc`, gpg('--armor', '--export', 'rehearsal@example.com'));
  const got = spawnSync('node', [`${tools}/fetch-backup.mjs`, '--name', 'lab', '--key', `${work}/public.asc`, '--dir', `${work}/store`,
    '--', 'node', `${tools}/snapshot.mjs`, '--config', `${LAB}/en-quire.config.yaml`], { encoding: 'utf8' });
  check('a backup of the running server is taken and encrypted', got.status === 0, got.stderr);
  const file = join(work, 'store', readdirSync(`${work}/store`)[0]);
  check('the stored file gives nothing away', !/manifest|START-HERE|discovery|sk-lab/.test(readFileSync(file, 'latin1')));

  writeFileSync(`${work}/open.tar`, gpg('--decrypt', file));
  const put = spawnSync('node', [`${tools}/restore.mjs`, '--from', `${work}/open.tar`, '--to', `${work}/restored`], { encoding: 'utf8' });
  check('it restores into an empty folder and passes its own checks', put.status === 0, put.stderr);
  console.log(put.stdout.trim().split('\n').slice(0, 3).map((l) => `     ${l}`).join('\n'));
  check('every version, waiting change and rejected change is the same', refs(`${work}/restored/brain`) === refs(`${LAB}/brain`));

  const settings = `${work}/restored/en-quire.config.yaml`;
  writeFileSync(settings, readFileSync(settings, 'utf8').replace(/^port: \d+$/m, 'port: 3296'));
  server = spawn('node', [`${REPO}/packages/en-quire/dist/bin.js`, '--config', settings], {
    stdio: 'ignore', env: { PATH: process.env.PATH, HOME: work, LANG: 'en_GB.UTF-8' },
  });
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { await sleep(250); up = await fetch(`${COPY}/health`).then((r) => r.ok, () => false); }
  check('a server starts from the restored folder', up);
  if (up) {
    for (const who of ['manager', 'hr', 'rep', 'owner']) {
      const [a, b] = [await view(LIVE, KEYS[who]), await view(COPY, KEYS[who])];
      check(`the ${who} sees the same queue, decisions, folders and documents on both`, a === b && a.includes('/review 200'));
    }
    const denied = await view(COPY, KEYS.rep);
    check('the restored server still hides the HR document from the rep', denied.includes('salary-bands.md 404') && !denied.includes('QUOKKABAND'));
  }
} catch (err) {
  check('the rehearsal ran to the end', false, err.message);
} finally {
  if (server) { server.kill(); await sleep(300); }
  spawnSync('gpgconf', ['--homedir', work, '--kill', 'all']);
  rmSync(work, { recursive: true, force: true });
}
console.log(`\n=== ${checks} restore checks, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
