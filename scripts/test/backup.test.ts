// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
//
// A backup is only worth something if it can be restored. These tests make a
// brain, back it up, encrypt it, restore it into an empty folder and compare.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { loadConfig } from '@nullproof-studio/en-core';
import { backupsToRemove, tarWatcher } from '../backup/fetch-backup.mjs';

const tool = (name: string) => resolve('scripts/backup', name);
const hasGpg = spawnSync('gpg', ['--version']).status === 0;
let dir: string;
let brain: string;
let config: string;
const git = (where: string, ...args: string[]) => execFileSync('git', ['-C', where, ...args], { encoding: 'utf8' });
const run = (name: string, ...args: string[]) => spawnSync('node', [tool(name), ...args], { encoding: 'buffer', maxBuffer: 1 << 28 });
const refs = (where: string) => git(where, 'for-each-ref', '--format=%(refname) %(objectname)');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'backup-test-'));
  brain = join(dir, 'live', 'brain');
  mkdirSync(join(brain, 'hr'), { recursive: true });
  git(brain, 'init', '--quiet', '-b', 'main');
  for (const [k, v] of [['user.name', 'Brain Server'], ['user.email', 'brain@example.com'], ['commit.gpgsign', 'false']]) git(brain, 'config', k, v);
  writeFileSync(join(brain, 'hr', 'pay bands.md'), '# Pay\n');
  git(brain, 'add', '.');
  git(brain, 'commit', '--quiet', '-m', 'first');
  git(brain, 'checkout', '--quiet', '-b', 'propose/sam/hr/pay bands.md/20260101T000000Z'.replace(' ', '-'));
  writeFileSync(join(brain, 'hr', 'pay bands.md'), '# Pay\n\nWaiting.\n');
  git(brain, 'commit', '--quiet', '-am', 'waiting');
  git(brain, 'update-ref', 'refs/rejected/eve/hr/x.md/20260102T000000Z', 'HEAD');
  git(brain, 'checkout', '--quiet', 'main');

  const db = new Database(join(dir, 'live', 'enquire.db'));
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE review_decisions (id INTEGER PRIMARY KEY, note TEXT); CREATE TABLE caller_names (id TEXT, name TEXT);
    INSERT INTO review_decisions (note) VALUES ('no, wrong figure'), (NULL); INSERT INTO caller_names VALUES ('1', 'Sam')`);
  db.close();
  mkdirSync(join(dir, 'live', 'logs'));
  writeFileSync(join(dir, 'live', 'logs', 'combined.log'), '{"message":"a"}\n');
  writeFileSync(join(dir, 'live', 'logs', 'combined-2026-01-01.log'), '{"message":"b"}\n');
  writeFileSync(join(dir, 'live', 'entra-client-secret'), 'THE-CLIENT-SECRET');
  config = join(dir, 'live', 'brain.config.yaml');
  writeFileSync(config, `# The settings of this brain.\ndocument_roots:\n  brain:\n    path: ${brain} # the documents\ndatabase: ${join(dir, 'live', 'enquire.db')}\nlogging:\n  dir: logs\n`);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function snapshot(): { tar: string; said: string } {
  const r = run('snapshot.mjs', '--config', config);
  expect(r.status, r.stderr.toString()).toBe(0);
  const tar = join(dir, 'brain.tar');
  writeFileSync(tar, r.stdout);
  return { tar, said: r.stderr.toString() };
}

describe('snapshot and restore', () => {
  it('brings back every document, change, decision, log and setting, in a place that works', () => {
    const { tar } = snapshot();
    const to = join(dir, 'restored');
    const r = run('restore.mjs', '--from', tar, '--to', to);
    expect(r.status, r.stderr.toString()).toBe(0);
    expect(r.stdout.toString()).toContain('1 commits on main, 1 waiting change(s), 1 rejected change(s)');
    expect(refs(join(to, 'brain'))).toBe(refs(brain));
    expect(git(join(to, 'brain'), 'status', '--porcelain')).toBe('');
    expect(git(join(to, 'brain'), 'config', 'user.name').trim()).toBe('Brain Server');
    expect(readFileSync(join(to, 'brain', 'hr', 'pay bands.md'), 'utf8')).toBe('# Pay\n');
    const db = new Database(join(to, 'enquire.db'), { readonly: true });
    expect(db.prepare('SELECT note FROM review_decisions ORDER BY id').all()).toEqual([{ note: 'no, wrong figure' }, { note: null }]);
    db.close();
    expect(readFileSync(join(to, 'logs', 'combined-2026-01-01.log'), 'utf8')).toBe('{"message":"b"}\n');
    expect(readFileSync(join(to, 'brain.config.yaml'), 'utf8')).toContain('# The settings of this brain.');
    const loaded = loadConfig(join(to, 'brain.config.yaml'));
    expect([loaded.document_roots.brain.path, loaded.database, loaded.logging.dir]).toEqual([join(to, 'brain'), join(to, 'enquire.db'), join(to, 'logs')]);
    for (const f of ['enquire.db', 'logs/combined.log', 'brain.config.yaml', 'brain/hr/pay bands.md']) expect(statSync(join(to, f)).mode & 0o077, f).toBe(0);
  });

  it('never holds the client secret', () => {
    const { tar } = snapshot();
    expect(readFileSync(tar).includes('THE-CLIENT-SECRET')).toBe(false);
  });

  it('keeps files that were never committed apart from the approved ones, and says so', () => {
    writeFileSync(join(brain, 'hr', 'draft.md'), 'not approved');
    const { tar, said } = snapshot();
    expect(said).toContain('1 file(s) on disk were never approved');
    const to = join(dir, 'restored');
    expect(run('restore.mjs', '--from', tar, '--to', to).status).toBe(0);
    expect(existsSync(join(to, 'brain', 'hr', 'draft.md'))).toBe(false);
    expect(readFileSync(join(to, 'uncommitted', 'brain', 'hr', 'draft.md'), 'utf8')).toBe('not approved');
  });

  it('warns when the settings file holds keys', () => {
    writeFileSync(config, `${readFileSync(config, 'utf8')}callers:\n  bot:\n    key: abc\n    scopes: []\n`);
    expect(snapshot().said).toContain('holds 1 key(s)');
  });

  it('restores the approved branch, whichever one is checked out', () => {
    const waiting = git(brain, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/propose').trim();
    git(brain, 'checkout', '--quiet', waiting);
    const { tar } = snapshot();
    const to = join(dir, 'restored');
    expect(run('restore.mjs', '--from', tar, '--to', to).status).toBe(0);
    expect(git(join(to, 'brain'), 'branch', '--show-current').trim()).toBe('main');
    expect(readFileSync(join(to, 'brain', 'hr', 'pay bands.md'), 'utf8')).toBe('# Pay\n');
  });

  it('is whole when the repository has another working copy, in use or gone', () => {
    git(brain, 'worktree', 'add', '--quiet', '--detach', join(dir, 'scratch'));
    writeFileSync(join(dir, 'scratch', 'x.md'), 'other work');
    git(join(dir, 'scratch'), 'add', 'x.md');
    git(join(dir, 'scratch'), 'commit', '--quiet', '-m', 'other work');
    for (const n of [1, 2]) {
      const r = run('restore.mjs', '--from', snapshot().tar, '--to', join(dir, `restored-${n}`));
      expect(r.status, r.stderr.toString()).toBe(0);
      rmSync(join(dir, 'scratch'), { recursive: true, force: true });
    }
  });

  it('keeps staged files, ignored files and a repository inside the brain', () => {
    writeFileSync(join(brain, '.gitignore'), 'private/\n');
    for (const d of ['private', 'nested']) mkdirSync(join(brain, d));
    writeFileSync(join(brain, 'private', 'a.md'), 'ignored');
    git(join(brain, 'nested'), 'init', '--quiet');
    writeFileSync(join(brain, 'nested', 'b.md'), 'nested');
    writeFileSync(join(brain, 'hr', 'pay bands.md'), '# Pay\n\nStaged.\n');
    git(brain, 'add', 'hr');
    const { tar } = snapshot();
    const to = join(dir, 'restored');
    expect(run('restore.mjs', '--from', tar, '--to', to).status).toBe(0);
    const loose = (f: string) => readFileSync(join(to, 'uncommitted', 'brain', f), 'utf8');
    expect([loose('private/a.md'), loose('nested/b.md'), loose('hr/pay bands.md')]).toEqual(['ignored', 'nested', '# Pay\n\nStaged.\n']);
    expect(readFileSync(join(to, 'brain', 'hr', 'pay bands.md'), 'utf8')).toBe('# Pay\n');
  });

  it('fails when the database, the logs or a root that the settings name is missing', () => {
    const good = readFileSync(config, 'utf8');
    for (const [from, to, says] of [['enquire.db', 'gone.db', 'no database'], ['dir: logs', 'dir: gone', 'no log folder'], [`path: ${brain}`, 'path: gone', 'no folder']]) {
      writeFileSync(config, good.replace(from, to));
      const r = run('snapshot.mjs', '--config', config);
      expect([r.status, r.stdout.length], from).toEqual([1, 0]);
      expect(r.stderr.toString()).toContain(says);
    }
  });

  it('does not call a restore complete when a decision is about a version it does not have', () => {
    const db = new Database(join(dir, 'live', 'enquire.db'));
    db.exec("ALTER TABLE review_decisions ADD COLUMN root TEXT; ALTER TABLE review_decisions ADD COLUMN commit_id TEXT");
    const head = git(brain, 'rev-parse', 'HEAD').trim();
    db.prepare('UPDATE review_decisions SET root = ?, commit_id = ? WHERE id = 1').run('brain', head);
    db.close();
    const first = run('restore.mjs', '--from', snapshot().tar, '--to', join(dir, 'r1'));
    expect(first.stdout.toString()).toContain('every check passed');
    const again = new Database(join(dir, 'live', 'enquire.db'));
    again.prepare('UPDATE review_decisions SET root = ?, commit_id = ? WHERE id = 2').run('brain', 'f'.repeat(40));
    again.close();
    const second = run('restore.mjs', '--from', snapshot().tar, '--to', join(dir, 'r2'));
    expect(second.stdout.toString()).toContain('NOT COMPLETE');
    expect(second.stdout.toString()).toContain('1 decision(s) are about a version that is not in this backup');
  });

  it('carries a pinned key file, so that the restored brain can start', () => {
    writeFileSync(join(dir, 'live', 'idp.json'), JSON.stringify({ keys: [{ kty: 'RSA', n: 'AQAB', e: 'AQAB', kid: 'k' }] }));
    writeFileSync(config, `${readFileSync(config, 'utf8')}transport: streamable-http\nauth:\n  mode: oauth-external\n  resource: https://brain.example.com/mcp\n  providers:\n    - issuer: https://idp.example.com\n      audience: a\n      jwks_file: idp.json\nrbac:\n  roles:\n    r: [{ path: "brain/**", permissions: [read] }]\n  bindings: [{ idp_role: r, roles: [r] }]\n`);
    const to = join(dir, 'restored');
    expect(run('restore.mjs', '--from', snapshot().tar, '--to', to).status).toBe(0);
    expect(loadConfig(join(to, 'brain.config.yaml')).auth.providers).toHaveLength(1);
  });

  it('cannot be stopped by someone who keeps proposing', async () => {
    const flood = spawn('sh', ['-c', 'i=0; while :; do i=$((i+1)); git update-ref "refs/heads/propose/eve/x.md/$i" HEAD; done'], { cwd: brain, stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 300));
      for (let n = 0; n < 2; n++) {
        const out = join(dir, `flood-${n}`);
        const r = run('restore.mjs', '--from', snapshot().tar, '--to', out);
        expect(r.status, r.stderr.toString()).toBe(0);
        expect(r.stdout.toString()).toContain('every check passed');
      }
    } finally {
      flood.kill('SIGKILL');
      await new Promise((r) => flood.on('close', r));
    }
  }, 60_000);

  it('leaves no open copy behind when it is stopped while nobody reads what it sends', async () => {
    const temp = join(dir, 'temp2');
    mkdirSync(temp);
    writeFileSync(join(dir, 'live', 'logs', 'big.log'), Buffer.alloc(5_000_000, 'x'));
    const child = spawn('node', [tool('snapshot.mjs'), '--config', config], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TMPDIR: temp } });
    for (let i = 0; i < 400 && !child.stdout.readableLength; i++) { child.stdout.read(0); await new Promise((r) => setTimeout(r, 10)); }
    child.kill('SIGTERM');
    await new Promise((r) => { child.on('exit', r); });
    expect(readdirSync(temp)).toEqual([]);
    child.stdout.destroy();
  }, 20_000);

  it('leaves no open copy behind when it is stopped', async () => {
    const temp = join(dir, 'temp');
    mkdirSync(temp);
    const child = spawn('node', [tool('snapshot.mjs'), '--config', config], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TMPDIR: temp } });
    for (let i = 0; i < 200 && readdirSync(temp).length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(readdirSync(temp)).toHaveLength(1);
    child.kill('SIGTERM');
    await new Promise((r) => child.on('close', r));
    expect(readdirSync(temp)).toEqual([]);
  });

  it('writes nothing at all when something is wrong', () => {
    writeFileSync(join(dir, 'live', 'enquire.db'), 'this is not a database, and it is long enough to be read as one '.repeat(20));
    const r = run('snapshot.mjs', '--config', config);
    expect(r.status).toBe(1);
    expect(r.stdout).toHaveLength(0);
    expect(r.stderr.toString()).toContain('BACKUP FAILED');
  });

  it('does not restore over anything', () => {
    const { tar } = snapshot();
    const r = run('restore.mjs', '--from', tar, '--to', join(dir, 'live'));
    expect(r.status).toBe(1);
    expect(r.stderr.toString()).toContain('is not empty');
    expect(git(brain, 'status', '--porcelain')).toBe('');
  });

  it('refuses a backup that was changed, has a file added, or has one missing', () => {
    const { tar } = snapshot();
    const open = join(dir, 'open');
    const repack = (change: () => void) => {
      rmSync(open, { recursive: true, force: true });
      mkdirSync(open);
      execFileSync('tar', ['-xf', tar, '-C', open]);
      change();
      const bad = join(dir, 'bad.tar');
      execFileSync('tar', ['-cf', bad, '-C', open, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
      rmSync(join(dir, 'bad-out'), { recursive: true, force: true });
      const r = run('restore.mjs', '--from', bad, '--to', join(dir, 'bad-out'));
      expect(r.status).toBe(1);
      return r.stderr.toString();
    };
    expect(repack(() => writeFileSync(join(open, 'logs', 'combined.log'), '{"message":"changed"}\n'))).toContain('logs/combined.log is not the file that was backed up');
    expect(repack(() => writeFileSync(join(open, 'logs', 'extra.log'), 'x'))).toContain('logs/extra.log is not the file');
    expect(repack(() => rmSync(join(open, 'database.db')))).toContain('missing from the backup: database.db');
  });
});

describe('which old backups go', () => {
  const b = (stamp: string, name = 'sales') => `${name}-${stamp}Z.tar.gpg`;

  it('keeps the newest of each recent day and of each recent month', () => {
    const files = ['20260301T020000', '20260301T220000', '20260228T020000', '20260227T020000', '20260131T020000', '20260115T020000', '20251231T020000'].map((s) => b(s));
    expect(backupsToRemove(files, 'sales', 2, 3).sort()).toEqual(['20251231T020000', '20260115T020000', '20260227T020000', '20260301T020000'].map((s) => b(s)).sort());
  });

  it('looks only at finished backups of this brain', () => {
    const others = [b('20200101T000000', 'hr'), b('20200101T000000', 'sales-eu'), 'sales-20200101T000000Z.tar.gpg.part', 'sales.txt', 'sales-notes.tar.gpg'];
    expect(backupsToRemove([...others, b('20260301T020000')], 'sales', 1, 0)).toEqual([]);
  });

  it('never removes the one just saved, even when the clock of this machine is wrong', () => {
    const saved = b('19700101T000000');
    expect(backupsToRemove([b('20260301T020000'), b('20260228T020000'), saved], 'sales', 1, 0, saved)).toEqual([b('20260228T020000')]);
  });

  it('never runs out because new backups stopped coming', () => {
    const old = ['20200103T000000', '20200102T000000'].map((s) => b(s));
    expect(backupsToRemove(old, 'sales', 30, 12)).toEqual([]);
  });
});

describe('what counts as a backup', () => {
  const verdict = (data: Buffer, piece: number) => {
    const w = tarWatcher();
    w.stream.resume();
    for (let i = 0; i < data.length; i += piece) w.stream.write(data.subarray(i, i + piece));
    return w.problem();
  };

  it('takes a whole one however it is cut into pieces, and no shortened one', () => {
    const tar = readFileSync(snapshot().tar);
    for (const piece of [1 << 20, 4096, 777]) expect(verdict(tar, piece), String(piece)).toBeNull();
    // tar pads its end with zeros, which may go missing without harm.
    let end = tar.length;
    while (tar[end - 1] === 0) end--;
    for (let cut = 1; cut < 40; cut++) expect(verdict(tar.subarray(0, Math.floor((end * cut) / 40)), 1 << 20), String(cut)).not.toBeNull();
  });

  it('takes nothing else', () => {
    const other = join(dir, 'other.tar');
    execFileSync('tar', ['-cf', other, '-C', join(dir, 'live'), 'logs']);
    expect(verdict(readFileSync(other), 4096)).toContain('no manifest');
    expect(verdict(Buffer.from('This system is for authorised use only. '.repeat(500)), 4096)).toContain('not a backup');
    expect(verdict(Buffer.alloc(0), 4096)).not.toBeNull();
    expect(verdict(Buffer.alloc(50_000), 4096)).not.toBeNull();
  });
});

describe.skipIf(!hasGpg)('fetch', () => {
  let home: string;
  let key: string;
  const store = () => join(dir, 'store');
  const gpg = (...args: string[]) => execFileSync('gpg', ['--homedir', home, '--batch', '--quiet', ...args], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 });
  const fetchIt = (...command: string[]) => run('fetch-backup.mjs', '--name', 'sales', '--key', key, '--dir', store(), '--keep-days', '1', '--keep-months', '0', '--', ...command);

  beforeEach(() => {
    // Short path: gpg's socket paths have a length limit.
    home = mkdtempSync('/tmp/bk-');
    gpg('--passphrase', '', '--quick-generate-key', 'Backup Test <backup@example.com>', 'future-default', 'default', 'never');
    key = join(dir, 'public.asc');
    writeFileSync(key, gpg('--armor', '--export', 'backup@example.com'));
  });
  afterEach(() => {
    spawnSync('gpgconf', ['--homedir', home, '--kill', 'all']);
    rmSync(home, { recursive: true, force: true });
  });

  it('stores an encrypted backup that the private key opens and that restores', () => {
    mkdirSync(store());
    writeFileSync(join(store(), 'sales-20200101T000000Z.tar.gpg'), 'old');
    writeFileSync(join(store(), 'hr-20200101T000000Z.tar.gpg'), 'another brain');
    const r = fetchIt('node', tool('snapshot.mjs'), '--config', config);
    expect(r.status, r.stderr.toString()).toBe(0);
    const files = readdirSync(store()).sort();
    expect(files).toHaveLength(2);
    expect(files[0]).toBe('hr-20200101T000000Z.tar.gpg');
    const saved = readFileSync(join(store(), files[1]));
    for (const plain of ['manifest.json', 'wrong figure', 'Pay']) expect(saved.includes(plain), plain).toBe(false);
    const tar = join(dir, 'opened.tar');
    writeFileSync(tar, gpg('--decrypt', join(store(), files[1])));
    const out = run('restore.mjs', '--from', tar, '--to', join(dir, 'restored'));
    expect(out.status, out.stderr.toString()).toBe(0);
    expect(refs(join(dir, 'restored', 'brain'))).toBe(refs(brain));
  }, 60_000);

  it('keeps the old backups and leaves no half file when the fetch fails', () => {
    mkdirSync(store());
    const old = ['sales-20200101T000000Z.tar.gpg', 'sales-20200102T000000Z.tar.gpg'];
    for (const f of old) writeFileSync(join(store(), f), 'old');
    const half = "process.stdout.write('x'.repeat(5000), () => process.exit(3))";
    const notice = "process.stdout.write('This system is for authorised use only. '.repeat(200))";
    const cut = `const t = require('fs').readFileSync(${JSON.stringify(snapshot().tar)}); process.stdout.write(t.subarray(0, t.length - 20480))`;
    for (const command of [['node', '-e', half], ['node', '-e', "process.stdout.write('tiny')"], ['node', '-e', notice], ['node', '-e', cut], ['no-such-command-here']]) {
      const r = fetchIt(...command);
      expect(r.status, command.join(' ')).toBe(1);
      expect(r.stderr.toString()).toContain('BACKUP FAILED for sales');
      expect(readdirSync(store()).sort()).toEqual(old);
    }
  }, 60_000);

  it('stores a backup that shrank, removes nothing, and raises the alarm', () => {
    mkdirSync(store());
    writeFileSync(join(store(), 'sales-20200101T000000Z.tar.gpg'), Buffer.alloc(5_000_000));
    const r = fetchIt('node', tool('snapshot.mjs'), '--config', config);
    expect(r.status).toBe(1);
    expect(r.stderr.toString()).toContain('less than half the size');
    expect(readdirSync(store())).toHaveLength(2);
    // The next night it is compared with the good one again, not with this one.
    const next = fetchIt('node', tool('snapshot.mjs'), '--config', config);
    expect(next.status).toBe(1);
    expect(readdirSync(store()).filter((f) => f.endsWith('.gpg'))).toEqual(['sales-20200101T000000Z.tar.gpg']);
    const accepted = run('fetch-backup.mjs', '--name', 'sales', '--key', key, '--dir', store(), '--allow-smaller', '--', 'node', tool('snapshot.mjs'), '--config', config);
    expect(accepted.status, accepted.stderr.toString()).toBe(0);
  }, 60_000);

  it('stops, and says so, when the encryption fails or it takes too long', () => {
    mkdirSync(store());
    const endless = "const c = Buffer.alloc(1 << 20); const w = () => { while (process.stdout.write(c)); process.stdout.once('drain', w); }; w(); setInterval(() => {}, 1000)";
    const silent = 'setInterval(() => {}, 1000)';
    writeFileSync(join(dir, 'broken.asc'), '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nAAAA\n-----END PGP PUBLIC KEY BLOCK-----\n');
    const start = Date.now();
    const bad = run('fetch-backup.mjs', '--name', 'sales', '--key', join(dir, 'broken.asc'), '--dir', store(), '--', 'node', '-e', endless);
    expect(bad.status).toBe(1);
    expect(bad.stderr.toString()).toContain('the encryption ended');
    const slow = run('fetch-backup.mjs', '--name', 'sales', '--key', key, '--dir', store(), '--minutes', '0.03', '--', 'node', '-e', silent);
    expect(slow.status).toBe(1);
    expect(slow.stderr.toString()).toContain('not finished after 0.03 minutes');
    expect(Date.now() - start).toBeLessThan(20_000);
    expect(readdirSync(store())).toEqual([]);
  }, 60_000);

  it('refuses a private key', () => {
    writeFileSync(key, gpg('--armor', '--export-secret-keys', 'backup@example.com'));
    const r = fetchIt('node', '-e', '1');
    expect(r.status).toBe(1);
    expect(r.stderr.toString()).toContain('PRIVATE key');
  });
});
