#!/usr/bin/env node
// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
//
// Writes one backup of a brain to standard output, as a tar file. Runs on the
// server, as the server's own account, while the server is running.
//
//   node scripts/backup/snapshot.mjs --config <settings file> > brain.tar
//
// In it: every document with its whole history, the waiting and the rejected
// changes, the database, the log files, the settings file, and a list of what
// is in it with a checksum for each file. Files that were changed on disk and
// never committed are kept apart, under uncommitted/.
//
// It ends with an error, and writes nothing, when something that the settings
// name is missing. Half a backup that looks like a whole one is worse than none.
//
// Never in it: the client secret. It is not in the settings file. After a
// restore you make a new one.
//
// The tar file is NOT encrypted. fetch-backup.mjs encrypts it as it arrives.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, cpSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { parse } from 'yaml';

process.umask(0o077);
const say = (text) => process.stderr.write(`${text}\n`);
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
const setting = (dir, name) => { try { return git(dir, 'config', '--local', '--get', name).trim(); } catch { return null; } };

const { values } = parseArgs({ options: { config: { type: 'string', short: 'c' } } });
if (!values.config) { say('Usage: node snapshot.mjs --config <settings file> > brain.tar'); process.exit(2); }
if (process.stdout.isTTY) { say('Refusing to write a tar file to the screen. Send it to a file or a pipe.'); process.exit(2); }

const configPath = resolve(values.config);
const here = dirname(configPath);
const stage = mkdtempSync(join(tmpdir(), 'brain-backup-'));
// What is in here is not encrypted, so it goes however this program ends.
let tar;
const clean = () => { tar?.kill('SIGKILL'); rmSync(stage, { recursive: true, force: true }); };
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { clean(); process.exit(1); });

/**
 * The branch that holds the approved documents, by the server's own rule
 * (GitOperations.resolveDefaultBranch). Not simply the one that is checked out.
 */
function approvedBranch(path, configured) {
  const exists = (b) => { try { git(path, 'rev-parse', '--verify', '--quiet', `refs/heads/${b}`); return true; } catch { return false; } };
  let remote = null;
  try { remote = git(path, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').trim().replace(/^origin\//, ''); } catch { /* no remote */ }
  const branch = [configured, remote, 'main', 'master'].find((b) => b && exists(b));
  if (!branch || branch.startsWith('propose/')) throw new Error(`cannot tell which branch of ${path} holds the approved documents. Set git.default_branch`);
  return branch;
}

/** Files on disk that differ from the approved ones, or that git does not know at all. The server serves them too. */
function keepLooseFiles(name, path, branch) {
  const listed = new Set([
    ...git(path, 'diff', '--name-only', '-z', branch).split('\0'),
    ...git(path, 'ls-files', '-z', '--others').split('\0'),
  ].filter(Boolean));
  const target = join(stage, 'uncommitted', name);
  let kept = 0;
  const skipped = [];
  const keep = (rel) => {
    const from = join(path, rel);
    if (!existsSync(from)) return;
    const st = lstatSync(from);
    if (st.isDirectory()) {
      // A repository inside the brain: git lists only its folder.
      for (const e of readdirSync(from)) if (e !== '.git') keep(join(rel, e));
    } else if (st.isFile()) {
      mkdirSync(dirname(join(target, rel)), { recursive: true });
      copyFileSync(from, join(target, rel));
      kept++;
    } else skipped.push(rel);
  };
  for (const rel of listed) keep(rel);
  if (kept > 0) say(`${name}: ${kept} file(s) on disk were never approved through the brain. They are kept apart, under uncommitted/.`);
  if (skipped.length > 0) say(`${name}: NOT in this backup, because they are links or special files: ${skipped.join(', ')}`);
  return kept;
}

/** Changes whenever a decision is recorded. */
function decisionsMade(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'review_decisions'").get() === undefined) return 0;
    return db.prepare('SELECT max(id) AS last FROM review_decisions').get().last ?? 0;
  } finally { db.close(); }
}

/** Read in pieces: a log can be larger than what fits in memory. */
async function checksum(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

try {
  const text = readFileSync(configPath, 'utf8');
  const config = parse(text) ?? {};
  const manifest = {
    format: 1,
    created_at: new Date().toISOString(),
    settings_file: basename(configPath),
    roots: {}, database: null, logs: null, key_files: [], files: {},
  };

  const roots = config.document_roots ?? {};
  if (Object.keys(roots).length === 0) throw new Error('the settings file names no document_roots');
  mkdirSync(join(stage, 'roots'));
  const dbPath = resolve(here, config.database ?? '.enquire.db');
  if (!existsSync(dbPath)) throw new Error(`there is no database at ${dbPath}. Decisions would be missing from the backup`);
  const paths = Object.fromEntries(Object.entries(roots).map(([name, root]) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`cannot back up a root with this name: ${name}`);
    const path = resolve(here, root.path);
    if (!existsSync(path)) throw new Error(`${name}: there is no folder at ${path}`);
    return [name, path];
  }));
  const isGit = (path) => existsSync(join(path, '.git'));

  // The server goes on working meanwhile. The database is taken first, so every
  // decision in it is about a version that the histories, taken after it, hold.
  // Do both again if a decision was made in between. New proposals do not
  // matter, and must not: anyone can make them, as many as they like.
  for (let attempt = 1; ; attempt++) {
    const before = decisionsMade(dbPath);

    // SQLite's own backup. A plain copy of a database in use can be broken.
    const copy = join(stage, 'database.db');
    rmSync(copy, { force: true });
    const db = new Database(dbPath, { readonly: true });
    await db.backup(copy);
    db.close();

    for (const [name, path] of Object.entries(paths)) {
      if (!isGit(path)) continue;
      const bundle = join(stage, 'roots', `${name}.bundle`);
      // --all takes every ref: the approved branch, the waiting changes
      // (propose/...) and the rejected ones (refs/rejected/...). Without
      // --single-worktree it would also take extra working copies of the
      // repository, which are no part of the brain.
      git(path, 'bundle', 'create', '--quiet', bundle, '--single-worktree', '--all');
    }
    if (decisionsMade(dbPath) === before) break;
    if (attempt === 5) {
      say('Decisions were being made all the time. The newest may be missing from the table in this backup. They are in the history.');
      break;
    }
  }

  const check = new Database(join(stage, 'database.db'), { readonly: true });
  if (check.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('the copy of the database failed its check');
  const has = (t) => check.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) !== undefined;
  const count = (t) => (has(t) ? check.prepare(`SELECT count(*) AS n FROM ${t}`).get().n : 0);
  manifest.database = { decisions: count('review_decisions'), people: count('caller_names') };
  check.close();

  for (const [name, path] of Object.entries(paths)) {
    if (!isGit(path)) {
      cpSync(path, join(stage, 'roots', name), { recursive: true });
      manifest.roots[name] = { kind: 'folder' };
      say(`${name}: not a git repository, so only the files as they are now are in this backup.`);
      continue;
    }
    const branch = approvedBranch(path, roots[name].git?.default_branch ?? config.git?.default_branch);
    const refs = {};
    for (const line of git(path, 'bundle', 'list-heads', join(stage, 'roots', `${name}.bundle`)).trim().split('\n')) {
      const space = line.indexOf(' ');
      if (line.slice(space + 1) !== 'HEAD') refs[line.slice(space + 1)] = line.slice(0, space);
    }
    manifest.roots[name] = {
      kind: 'git', branch, refs,
      user_name: setting(path, 'user.name'),
      user_email: setting(path, 'user.email'),
      uncommitted: keepLooseFiles(name, path, branch),
    };
  }

  if (config.logging?.dir) {
    const logDir = resolve(here, config.logging.dir);
    if (!existsSync(logDir)) throw new Error(`there is no log folder at ${logDir}. Logs would be missing from the backup`);
    mkdirSync(join(stage, 'logs'));
    // Twice: at midnight UTC a file gets a new name while the list is read.
    for (let pass = 0; pass < 2; pass++) {
      for (const f of readdirSync(logDir).filter((n) => n.endsWith('.log'))) {
        if (pass === 0 || !existsSync(join(stage, 'logs', f))) {
          try { copyFileSync(join(logDir, f), join(stage, 'logs', f)); } catch (err) { if (err.code !== 'ENOENT') throw err; }
        }
      }
    }
    manifest.logs = readdirSync(join(stage, 'logs')).length;
  } else {
    say('The settings name no log folder, so there are no logs in this backup.');
  }

  // Signing keys that the settings pin in a file. They are public keys.
  for (const [i, provider] of (config.auth?.providers ?? []).entries()) {
    if (!provider?.jwks_file) continue;
    const file = `provider-${i}-keys.json`;
    mkdirSync(join(stage, 'keys'), { recursive: true });
    copyFileSync(resolve(here, provider.jwks_file), join(stage, 'keys', file));
    manifest.key_files.push({ provider: i, file });
  }

  writeFileSync(join(stage, 'settings.yaml'), text);
  const keys = Object.values(config.callers ?? {}).filter((c) => c?.key).length
    + (config.search?.semantic?.api_key ? 1 : 0)
    + Object.values(roots).filter((r) => r?.git?.pr_hook_secret).length + (config.git?.pr_hook_secret ? 1 : 0);
  manifest.keys_in_settings = keys;
  if (keys > 0) say(`The settings file holds ${keys} key(s), so this backup does too. For real use, sign in through Entra and use the *_env settings.`);

  const found = [];
  const walk = (at = '') => {
    for (const e of readdirSync(join(stage, at), { withFileTypes: true })) {
      const rel = at ? `${at}/${e.name}` : e.name;
      if (e.isDirectory()) walk(rel);
      else if (e.isFile()) found.push(rel);
      else throw new Error(`cannot back up ${rel}: it is neither a file nor a folder`);
    }
  };
  walk();
  for (const rel of found) manifest.files[rel] = await checksum(join(stage, rel));
  writeFileSync(join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  // Written last, and only after everything above worked. A backup that went
  // wrong ends with an error and no tar file.
  tar = spawn('tar', ['-cf', '-', '-C', stage, '.'], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const code = await new Promise((done, failed) => { tar.on('error', failed); tar.on('close', done); });
  if (code !== 0) throw new Error('tar did not finish');
  say(`Backup written: ${Object.keys(manifest.roots).length} root(s), ${manifest.database.decisions} decision(s), ${manifest.logs ?? 'no'} log file(s).`);
} catch (err) {
  say(`BACKUP FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  clean();
}
