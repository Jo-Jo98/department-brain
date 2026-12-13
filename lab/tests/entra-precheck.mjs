// Pre-check for Entra mode: does Microsoft accept the sign-in request?
//
// Opens the review page in a real headless Chrome and clicks "Sign in with your
// work account". It stops at Microsoft's own sign-in screen and never types
// anything there. A wrong tenant, client id or redirect address shows up here as
// an AADSTS error page instead of a sign-in prompt.
import { spawn } from 'node:child_process';

const BASE = 'http://localhost:3199';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9334;
const LAB = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const PROFILE = `${LAB}/.chrome-profile-precheck`; // a throwaway browser profile, kept out of your own
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank'], { stdio: 'ignore' });
let target;
for (let i = 0; i < 50 && !target; i++) {
  await sleep(200);
  try { target = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page'); } catch { /* not up yet */ }
}
if (!target) { chrome.kill(); throw new Error('Chrome did not start'); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let nextId = 1;
const pending = new Map();
let onLoad = null;
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
  if (msg.method === 'Page.loadEventFired' && onLoad) { const f = onLoad; onLoad = null; f(); }
};
const send = (method, params = {}) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
const loaded = (ms = 20000) => Promise.race([new Promise((resolve) => { onLoad = resolve; }), sleep(ms)]);
const js = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.result?.value;

let ok = false;
try {
  await send('Page.enable');
  await send('Runtime.enable');
  let p = loaded();
  await send('Page.navigate', { url: `${BASE}/review` });
  await p;
  console.log(`review page: ${(await js('document.body.innerText')).includes('Sign in with your work account') ? 'shows the work-account button' : 'UNEXPECTED CONTENT'}`);
  p = loaded();
  await js(`document.querySelector('a[href="/review/signin"]').click()`);
  await p;
  await sleep(2500); // Microsoft's page builds itself with script after load
  const host = await js('location.host');
  const title = await js('document.title');
  const text = (await js('document.body.innerText')) ?? '';
  const error = /AADSTS\d+[^\n]*/.exec(text)?.[0];
  const prompt = await js(`!!document.querySelector('input[type="email"], input[name="loginfmt"]')`);
  console.log(`arrived at: ${host}`);
  console.log(`page title: ${title}`);
  console.log(`sign-in prompt shown: ${prompt}`);
  console.log(`Microsoft error: ${error ? error.slice(0, 300) : 'none'}`);
  ok = host === 'login.microsoftonline.com' && !error && prompt;
} finally {
  ws.close();
  chrome.kill();
}
console.log(ok ? '\nRESULT: Microsoft accepted the request and is asking who to sign in.' : '\nRESULT: not accepted. See above.');
process.exit(ok ? 0 : 1);
