#!/usr/bin/env node
// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
//
// Fetches one backup of one brain, encrypts it as it arrives, and removes old
// backups by the rule below. It needs Node and gpg, and no other package.
//
// Run this on the BACKUP machine, not on the server. The backup machine asks
// for the data. The server holds no way to reach its backups, so someone who
// takes over the server cannot read, change or delete the ones already stored.
// They can send bad new ones. See README.md for what that means.
//
//   node fetch-backup.mjs --name sales --key sales-public.asc --dir /backups/sales \
//        -- ssh sales-brain-backup
//
//   --name         short name of the brain: small letters, digits and -
//   --key          file with the PUBLIC key to encrypt to. Keep the private key
//                  somewhere else: this machine cannot open its own backups.
//   --dir          where the backups go
//   --keep-days    newest backup of each of this many days    (default 30)
//   --keep-months  newest backup of each of this many months  (default 12)
//   --minutes      give up after this long                    (default 120)
//   --allow-smaller  accept a backup less than half the size of the last one
//   after --       the command that writes a backup to standard output. README.md
//                  says how to limit that login to this one command.
//
// Ends with an error, and removes no earlier backup, when any step fails.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Transform } from 'node:stream';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** A backup that shrank too much to be trusted ends in this. */
const SUSPECT = '.check-this';
const KEEP_SUSPECTS = 7;

const backupName = (name) => new RegExp(`^${name}-(\\d{4})(\\d{2})(\\d{2})T\\d{6}Z\\.tar\\.gpg$`);

/**
 * Which backups the rule lets go. Only names that are exactly a backup of this
 * brain are ever looked at, and `justSaved` is never among them, whatever this
 * machine's clock says.
 */
export function backupsToRemove(files, name, keepDays, keepMonths, justSaved) {
  const isBackup = backupName(name);
  const days = new Set();
  const months = new Set();
  const remove = [];
  for (const file of files.filter((f) => isBackup.test(f)).sort().reverse()) {
    const [, y, m, d] = isBackup.exec(file);
    let keep = false;
    // Days and months that HAVE a backup are counted, so that old backups do
    // not run out when new ones stop coming.
    if (!days.has(`${y}${m}${d}`) && days.size < keepDays) { days.add(`${y}${m}${d}`); keep = true; }
    if (!months.has(`${y}${m}`) && months.size < keepMonths) { months.add(`${y}${m}`); keep = true; }
    if (!keep && file !== justSaved) remove.push(file);
  }
  return remove;
}

/**
 * Passes a tar file through and afterwards says what was wrong with it, or
 * null. It follows the file from entry to entry, so a message of a login
 * server, a file that was cut off and a tar of something else are all noticed.
 */
export function tarWatcher() {
  let header = Buffer.alloc(0);
  let skip = 0; // bytes of the current entry still to come
  let ended = false;
  let bad = false;
  let manifest = false;
  const read = (h) => {
    if (h.every((b) => b === 0)) { ended = true; return; }
    const size = h[124] & 0x80 ? Number(h.readBigUInt64BE(128)) : parseInt(h.toString('latin1', 124, 136), 8) || 0;
    if (h.toString('latin1', 257, 262) !== 'ustar') { bad = true; return; }
    if (/^(\.\/)?manifest\.json\0/.test(h.toString('latin1', 0, 100))) manifest = true;
    skip = Math.ceil(size / 512) * 512;
  };
  const stream = new Transform({
    transform(chunk, _encoding, done) {
      let at = 0;
      while (at < chunk.length && !ended && !bad) {
        if (skip > 0) {
          const n = Math.min(skip, chunk.length - at);
          skip -= n;
          at += n;
        } else {
          const n = Math.min(512 - header.length, chunk.length - at);
          header = Buffer.concat([header, chunk.subarray(at, at + n)]);
          at += n;
          if (header.length === 512) { read(header); header = Buffer.alloc(0); }
        }
      }
      done(null, chunk);
    },
  });
  return {
    stream,
    problem() {
      if (bad || (!ended && !manifest && header.length > 0)) return 'what arrived is not a backup';
      if (!ended) return 'the backup was cut off before its end';
      return manifest ? null : 'what arrived is not a backup of a brain: it has no manifest';
    },
  };
}

const finished = (child, what) => new Promise((done, failed) => {
  child.on('error', (e) => failed(new Error(`${what} could not start: ${e.message}`)));
  child.on('close', (code, signal) => (code === 0 ? done() : failed(new Error(`${what} ended with ${signal ?? `exit code ${code}`}`))));
});

async function main() {
  process.umask(0o077);
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      name: { type: 'string' }, key: { type: 'string' }, dir: { type: 'string' },
      'keep-days': { type: 'string', default: '30' }, 'keep-months': { type: 'string', default: '12' },
      minutes: { type: 'string', default: '120' }, 'allow-smaller': { type: 'boolean', default: false },
    },
  });
  const { name, key } = values;
  const keepDays = Number(values['keep-days']);
  const keepMonths = Number(values['keep-months']);
  const minutes = Number(values.minutes);
  let part;
  let home;
  const clean = () => {
    if (part && existsSync(part)) unlinkSync(part);
    if (home) rmSync(home, { recursive: true, force: true });
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { clean(); process.exit(1); });
  try {
    if (!name || !key || !values.dir || positionals.length === 0) throw new Error('give --name, --key, --dir and, after --, the command that fetches the backup');
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error('--name may hold only small letters, digits and -');
    if (!Number.isInteger(keepDays) || keepDays < 1 || !Number.isInteger(keepMonths) || keepMonths < 0) throw new Error('--keep-days must be 1 or more, and --keep-months 0 or more');
    if (!(minutes > 0)) throw new Error('--minutes must be more than 0');
    const keyFile = resolve(key);
    const keyText = readFileSync(keyFile, 'utf8');
    if (keyText.includes('PRIVATE KEY')) throw new Error('--key holds a PRIVATE key. Give the public one, and keep the private one off this machine');
    if (!keyText.includes('BEGIN PGP PUBLIC KEY BLOCK')) throw new Error('--key does not hold a public key in text form (gpg --armor --export)');

    const dir = resolve(values.dir);
    mkdirSync(dir, { recursive: true });
    home = mkdtempSync(join(tmpdir(), 'brain-gpg-'));
    const file = `${name}-${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}.tar.gpg`;
    part = join(dir, `${file}.part`);
    if (existsSync(join(dir, file)) || existsSync(part)) throw new Error(`${file} is already there`);

    // The key comes from the file alone. This account's keyring is not used.
    const gpg = spawn('gpg', ['--homedir', home, '--batch', '--quiet', '--no-options', '--trust-model', 'always',
      '--recipient-file', keyFile, '--encrypt', '--output', part], { stdio: ['pipe', 'inherit', 'inherit'] });
    const source = spawn(positionals[0], positionals.slice(1), { stdio: ['ignore', 'pipe', 'inherit'] });
    const watcher = tarWatcher();
    // When one end stops, stop the other. Left alone, a fetch that nobody reads
    // waits for ever, and nobody hears about it.
    let timedOut = false;
    const stop = () => { source.kill(); source.stdout.destroy(); gpg.kill(); };
    const timer = setTimeout(() => { timedOut = true; stop(); }, minutes * 60_000);
    gpg.on('error', stop);
    gpg.on('close', (code) => { if (code !== 0) stop(); });
    source.on('error', () => gpg.stdin.destroy());
    gpg.stdin.on('error', () => { /* gpg ended early: its exit code says so */ });
    source.stdout.on('error', () => { /* as above, for the fetch */ });
    source.stdout.pipe(watcher.stream).pipe(gpg.stdin);
    const [encrypted, fetched] = await Promise.allSettled([finished(gpg, 'the encryption'), finished(source, 'the fetch')]);
    clearTimeout(timer);
    if (timedOut) throw new Error(`it was not finished after ${minutes} minutes`);
    // A fetch that failed by itself is the cause. One that was stopped is not.
    if (fetched.status === 'rejected' && !(encrypted.status === 'rejected' && source.killed)) throw fetched.reason;
    if (encrypted.status === 'rejected') throw encrypted.reason;
    const problem = watcher.problem();
    if (problem) throw new Error(problem);

    const isBackup = backupName(name);
    const last = readdirSync(dir).filter((f) => isBackup.test(f)).sort().pop();
    const size = statSync(part).size;
    if (last && !values['allow-smaller'] && size < statSync(join(dir, last)).size / 2) {
      // Under a name that is not a backup's: tomorrow's is compared with the
      // last good one again, and nothing is removed until a person has looked.
      renameSync(part, join(dir, `${file}${SUSPECT}`));
      part = undefined;
      const suspects = readdirSync(dir).filter((f) => f.endsWith(SUSPECT) && isBackup.test(f.slice(0, -SUSPECT.length))).sort();
      for (const old of suspects.slice(0, -KEEP_SUSPECTS)) unlinkSync(join(dir, old));
      throw new Error(`the new backup is less than half the size of ${last}. It is stored as ${file}${SUSPECT}, and no earlier backup was removed. Find out why. If it is right, run this again with --allow-smaller`);
    }
    renameSync(part, join(dir, file));
    part = undefined;
    console.log(`saved ${join(dir, file)} (${size} bytes, encrypted)`);

    for (const old of backupsToRemove(readdirSync(dir), name, keepDays, keepMonths, file)) {
      unlinkSync(join(dir, old));
      console.log(`removed ${old}`);
    }
  } catch (err) {
    console.error(`BACKUP FAILED${name ? ` for ${name}` : ''}: ${err.message}`);
    process.exitCode = 1;
  } finally {
    clean();
  }
}

// realpath: started through a link, the two would differ and nothing would run, in silence.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
