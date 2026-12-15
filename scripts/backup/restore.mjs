#!/usr/bin/env node
// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
//
// Puts a backup made by snapshot.mjs into an EMPTY folder and checks it.
//
//   node scripts/backup/restore.mjs --from brain.tar --to /path/to/new-folder
//
// It never writes into a folder that holds anything, so a restore cannot
// damage a brain that still works. Decrypt the backup first: see README.md.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { parseDocument } from 'yaml';

process.umask(0o077);
const say = (text) => process.stdout.write(`${text}\n`);
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** How many decisions name a version that the restored history does not hold. */
function missingVersions(dbFile) {
  const db = new Database(dbFile, { readonly: true });
  try {
    const columns = db.prepare('PRAGMA table_info(review_decisions)').all().map((c) => c.name);
    if (!columns.includes('commit_id') || !columns.includes('root')) return 0;
    return db.prepare('SELECT root, commit_id FROM review_decisions WHERE commit_id IS NOT NULL').all().filter(({ root, commit_id }) => {
      if (!SAFE_NAME.test(root) || !/^[0-9a-f]{40,64}$/.test(commit_id)) return true;
      try { git(join(to, root), 'cat-file', '-e', `${commit_id}^{commit}`); return false; } catch { return true; }
    }).length;
  } finally { db.close(); }
}

const { values } = parseArgs({ options: { from: { type: 'string' }, to: { type: 'string' } } });
if (!values.from || !values.to) { say('Usage: node restore.mjs --from <backup.tar> --to <empty folder>'); process.exit(2); }
const from = resolve(values.from);
const to = resolve(values.to);
if (existsSync(to) && readdirSync(to).length > 0) {
  process.stderr.write(`RESTORE STOPPED: ${to} is not empty. Give an empty or a new folder.\n`);
  process.exit(1);
}

const stage = mkdtempSync(join(tmpdir(), 'brain-restore-'));
// What is in here is not encrypted, so it goes however this program ends.
const clean = () => rmSync(stage, { recursive: true, force: true });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { clean(); process.exit(1); });

const warnings = [];
try {
  const names = execFileSync('tar', ['-tf', from], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n').filter(Boolean);
  if (names.some((n) => n.startsWith('/') || n.split('/').includes('..'))) throw new Error('the backup holds a path that leads outside its folder');
  execFileSync('tar', ['-xf', from, '-C', stage]);

  // Every file must be the one that was listed, and nothing may be added.
  const manifest = JSON.parse(readFileSync(join(stage, 'manifest.json'), 'utf8'));
  if (manifest.format !== 1) throw new Error(`this tool cannot read backup format ${manifest.format}`);
  if (!SAFE_NAME.test(manifest.settings_file) || Object.keys(manifest.roots).some((n) => !SAFE_NAME.test(n))) throw new Error('the backup holds a name that cannot be used');
  const seen = new Set();
  const found = [];
  const walk = (at = '') => {
    for (const name of readdirSync(join(stage, at))) {
      const rel = at ? `${at}/${name}` : name;
      const st = lstatSync(join(stage, rel));
      if (st.isDirectory()) { walk(rel); continue; }
      if (!st.isFile()) throw new Error(`${rel} is neither a file nor a folder`);
      if (rel === 'manifest.json') continue;
      found.push(rel);
    }
  };
  walk();
  for (const rel of found) {
    const hash = createHash('sha256');
    await pipeline(createReadStream(join(stage, rel)), hash); // in pieces: a log can be very large
    if (hash.digest('hex') !== manifest.files[rel]) throw new Error(`${rel} is not the file that was backed up`);
    seen.add(rel);
  }
  const missing = Object.keys(manifest.files).filter((f) => !seen.has(f));
  if (missing.length > 0) throw new Error(`missing from the backup: ${missing.join(', ')}`);

  mkdirSync(to, { recursive: true });
  const settings = parseDocument(readFileSync(join(stage, 'settings.yaml'), 'utf8'));
  for (const [name, root] of Object.entries(manifest.roots)) {
    const path = join(to, name);
    if (root.kind === 'git' && (!root.branch || root.branch.startsWith('propose/') || !root.refs[`refs/heads/${root.branch}`])) {
      // Checking out a proposal would put a change live that nobody approved.
      throw new Error(`${name}: the backup does not say which branch holds the approved documents`);
    }
    if (root.kind === 'folder') {
      cpSync(join(stage, 'roots', name), path, { recursive: true });
      say(`${name}: files restored. It had no history.`);
    } else {
      mkdirSync(path);
      git(path, 'init', '--quiet');
      git(path, 'fetch', '--quiet', '--update-head-ok', join(stage, 'roots', `${name}.bundle`), '+refs/*:refs/*');
      git(path, 'symbolic-ref', 'HEAD', `refs/heads/${root.branch}`);
      git(path, 'reset', '--quiet', '--hard');
      git(path, 'fsck', '--no-dangling');
      const refs = Object.fromEntries(git(path, 'for-each-ref', '--format=%(refname) %(objectname)').trim().split('\n').map((l) => l.split(' ')));
      const want = Object.entries(root.refs);
      if (want.length !== Object.keys(refs).length || want.some(([r, id]) => refs[r] !== id)) throw new Error(`${name}: the restored history is not the one that was backed up`);
      if (root.user_name) git(path, 'config', 'user.name', root.user_name);
      if (root.user_email) git(path, 'config', 'user.email', root.user_email);
      const n = (prefix) => want.filter(([r]) => r.startsWith(prefix)).length;
      say(`${name}: ${git(path, 'rev-list', '--count', 'HEAD').trim()} commits on ${root.branch}, ${n('refs/heads/propose/')} waiting change(s), ${n('refs/rejected/')} rejected change(s).`);
    }
    settings.setIn(['document_roots', name, 'path'], path);
  }
  if (existsSync(join(stage, 'uncommitted'))) {
    cpSync(join(stage, 'uncommitted'), join(to, 'uncommitted'), { recursive: true });
    say('uncommitted/: files that were never committed. Compare them by hand. Nobody approved them.');
  }

  if (manifest.database) {
    const path = join(to, 'enquire.db');
    copyFileSync(join(stage, 'database.db'), path);
    const db = new Database(path, { readonly: true });
    const ok = db.pragma('integrity_check', { simple: true }) === 'ok';
    db.close();
    if (!ok) throw new Error('the restored database failed its check');
    const unknown = missingVersions(path);
    if (unknown > 0) warnings.push(`${unknown} decision(s) are about a version that is not in this backup.`);
    say(`database: ${manifest.database.decisions} decision(s), ${manifest.database.people} person name(s).`);
  }
  if (!manifest.database) warnings.push('THERE IS NO DATABASE IN THIS BACKUP. Every decision and its reason is missing.');
  settings.set('database', join(to, 'enquire.db'));
  if (existsSync(join(stage, 'logs'))) {
    cpSync(join(stage, 'logs'), join(to, 'logs'), { recursive: true });
    settings.setIn(['logging', 'dir'], join(to, 'logs'));
    say(`logs: ${manifest.logs} file(s).`);
  } else {
    warnings.push('There are no logs in this backup: the settings named no log folder.');
  }
  for (const { provider, file } of manifest.key_files) {
    mkdirSync(join(to, 'keys'), { recursive: true });
    copyFileSync(join(stage, 'keys', file), join(to, 'keys', file));
    settings.setIn(['auth', 'providers', provider, 'jwks_file'], join(to, 'keys', file));
  }
  const settingsPath = join(to, manifest.settings_file);
  writeFileSync(settingsPath, settings.toString({ lineWidth: 0 }));

  say(`\nRestored the backup of ${manifest.created_at} to ${to}${warnings.length === 0 ? ', and every check passed.' : ', BUT IT IS NOT COMPLETE:'}`);
  for (const w of warnings) say(`  ${w}`);
  say(`Settings: ${settingsPath}. The paths in it now point here.`);
  say('Still to do: make a new client secret. It is never in a backup. If the brain pushed to a git remote, set the remote again.');
} catch (err) {
  process.stderr.write(`RESTORE FAILED: ${err instanceof Error ? err.message : String(err)}\n`);
  process.stderr.write(`Do not use what is in ${to}. Try another backup, into another empty folder.\n`);
  process.exitCode = 1;
} finally {
  clean();
}
