// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DailyLogStream, logFolderBytes } from '../../../src/shared/daily-log.js';
import { getLogger, initLogger } from '../../../src/shared/logger.js';

let dir: string;
let clock: Date;
const at = (iso: string) => { clock = new Date(iso); };
const open = (o: { mode?: number; keepDays?: number | null; onRemoved?: (f: string[]) => void } = {}, where = dir) =>
  new DailyLogStream(where, 'combined', { mode: o.mode ?? 0o600, keepDays: o.keepDays ?? null, onRemoved: o.onRemoved, now: () => clock });
const line = (s: DailyLogStream, text: string) => new Promise<void>((done) => { s.write(`${text}\n`, () => done()); });
/** Give a file the time of its last line, which the test clock cannot do. */
const lastLineAt = (name: string, iso: string) => utimesSync(join(dir, name), new Date(iso), new Date(iso));
const modeOf = (name: string) => (statSync(join(dir, name)).mode & 0o777).toString(8);

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'daily-log-')); });
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

describe('DailyLogStream', () => {
  it('keeps the current day under the plain name and dates the day before', async () => {
    at('2026-03-01T23:59:59Z');
    const s = open();
    await line(s, 'one');
    lastLineAt('combined.log', '2026-03-01T23:59:59Z');
    at('2026-03-02T00:00:01Z');
    await line(s, 'two');
    expect(readdirSync(dir).sort()).toEqual(['combined-2026-03-01.log', 'combined.log']);
    expect(readFileSync(join(dir, 'combined-2026-03-01.log'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(dir, 'combined.log'), 'utf8')).toBe('two\n');
  });

  it('dates a file left by an earlier run, and adds to it when it is still the same day', async () => {
    writeFileSync(join(dir, 'combined.log'), 'old\n');
    lastLineAt('combined.log', '2026-02-20T10:00:00Z');
    at('2026-03-02T08:00:00Z');
    await line(open(), 'new');
    expect(readFileSync(join(dir, 'combined-2026-02-20.log'), 'utf8')).toBe('old\n');
    lastLineAt('combined.log', '2026-03-02T08:00:00Z');
    at('2026-03-02T09:00:00Z');
    await line(open(), 'again');
    expect(readFileSync(join(dir, 'combined.log'), 'utf8')).toBe('new\nagain\n');
  });

  it('never writes over a file that already has the dated name', async () => {
    writeFileSync(join(dir, 'combined-2026-03-01.log'), 'first\n');
    writeFileSync(join(dir, 'combined.log'), 'second\n');
    lastLineAt('combined.log', '2026-03-01T10:00:00Z');
    at('2026-03-02T08:00:00Z');
    await line(open(), 'x');
    expect(readFileSync(join(dir, 'combined-2026-03-01.log'), 'utf8')).toBe('first\n');
    expect(readFileSync(join(dir, 'combined-2026-03-01-2.log'), 'utf8')).toBe('second\n');
  });

  it('leaves today\'s file alone when another process has already dated the old one', async () => {
    at('2026-03-01T12:00:00Z');
    const a = open();
    await line(a, 'a1');
    lastLineAt('combined.log', '2026-03-01T12:00:00Z');
    renameSync(join(dir, 'combined.log'), join(dir, 'combined-2026-03-01.log'));
    writeFileSync(join(dir, 'combined.log'), 'b2\n');
    lastLineAt('combined.log', '2026-03-02T00:00:01Z');
    at('2026-03-02T00:00:02Z');
    await line(a, 'a2');
    expect(readFileSync(join(dir, 'combined.log'), 'utf8')).toBe('b2\na2\n');
    expect(readdirSync(dir)).toHaveLength(2);
  });

  it('removes nothing unless a number of days is set', async () => {
    writeFileSync(join(dir, 'combined-2001-01-01.log'), 'x');
    at('2026-03-02T08:00:00Z');
    await line(open(), 'x');
    expect(readdirSync(dir)).toContain('combined-2001-01-01.log');
  });

  it('removes files past the limit, keeps the rest, touches nothing else, and reports it', async () => {
    for (const d of ['2026-01-31', '2026-02-01', '2026-03-01']) writeFileSync(join(dir, `combined-${d}.log`), 'x');
    writeFileSync(join(dir, 'combined-2026-01-31-2.log'), 'x');
    for (const other of ['error-2020-01-01.log', 'notes.txt', 'combined-2020-01-01.log.gz', 'mycombined-2020-01-01.log']) writeFileSync(join(dir, other), 'x');
    writeFileSync(join(dir, 'combined3.log'), 'x');
    lastLineAt('combined3.log', '2026-01-05T00:00:00Z');
    at('2026-03-03T08:00:00Z');
    const removed: string[][] = [];
    await line(open({ keepDays: 30, onRemoved: (f) => removed.push(f) }), 'x');
    expect(removed).toEqual([['combined-2026-01-31-2.log', 'combined-2026-01-31.log', 'combined3.log']]);
    expect(readdirSync(dir).sort()).toEqual([
      'combined-2020-01-01.log.gz', 'combined-2026-02-01.log', 'combined-2026-03-01.log', 'combined.log',
      'error-2020-01-01.log', 'mycombined-2020-01-01.log', 'notes.txt',
    ]);
  });

  it.runIf(process.platform === 'darwin')('goes on writing when an old file is locked, and still reports what it removed', async () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    for (const d of ['2026-01-01', '2026-01-02', '2026-01-03']) writeFileSync(join(dir, `combined-${d}.log`), 'x');
    const locked = join(dir, 'combined-2026-01-02.log');
    execFileSync('chflags', ['uchg', locked]); // as someone does to keep it for an inquiry
    try {
      at('2026-03-03T08:00:00Z');
      const removed: string[][] = [];
      const s = open({ keepDays: 30, onRemoved: (f) => removed.push(f) });
      await line(s, 'one');
      await line(s, 'two');
      expect(readFileSync(join(dir, 'combined.log'), 'utf8')).toBe('one\ntwo\n');
      expect(removed).toEqual([['combined-2026-01-01.log', 'combined-2026-01-03.log']]);
      expect(readFileSync(locked, 'utf8')).toBe('x');
    } finally {
      execFileSync('chflags', ['nouchg', locked]);
    }
  });

  it.runIf(process.platform === 'darwin')('goes on in the same file when yesterday\'s cannot be renamed', async () => {
    const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const path = join(dir, 'combined.log');
    writeFileSync(path, 'yesterday\n');
    lastLineAt('combined.log', '2026-03-01T10:00:00Z');
    execFileSync('chflags', ['uappnd', path]); // append only, as a log is sometimes protected
    try {
      at('2026-03-02T08:00:00Z');
      const s = open();
      await line(s, 'one');
      await line(s, 'two');
      expect(readFileSync(path, 'utf8')).toBe('yesterday\none\ntwo\n');
      expect(said.mock.calls.filter(([m]) => String(m).includes('Could not start a new log file'))).toHaveLength(1);
    } finally {
      execFileSync('chflags', ['nouappnd', path]);
    }
  });

  it('closes the files at start, before there is anything to log', () => {
    writeFileSync(join(dir, 'combined.log'), 'x', { mode: 0o644 });
    open();
    expect(modeOf('combined.log')).toBe('600');
  });

  it('closes every earlier file to other accounts, not only the current one', async () => {
    for (const f of ['combined.log', 'combined-2026-01-01.log', 'combined2.log', 'notes.log']) writeFileSync(join(dir, f), 'x', { mode: 0o644 });
    lastLineAt('combined.log', '2026-03-01T10:00:00Z');
    at('2026-03-02T08:00:00Z');
    await line(open(), 'x');
    expect(['combined.log', 'combined-2026-03-01.log', 'combined-2026-01-01.log', 'combined2.log', 'notes.log'].map(modeOf)).toEqual(['600', '600', '600', '600', '644']);
  });

  it('makes files only their owner can read, and tightens one that others could', async () => {
    writeFileSync(join(dir, 'combined.log'), '', { mode: 0o644 });
    at(new Date().toISOString());
    await line(open(), 'x');
    expect(modeOf('combined.log')).toBe('600');
    await line(open({ mode: 0o640 }), 'x');
    expect(modeOf('combined.log')).toBe('640');
  });

  it('makes a missing folder private', async () => {
    at('2026-03-02T08:00:00Z');
    await line(open({}, join(dir, 'new', 'logs')), 'x');
    expect(modeOf('new/logs')).toBe('700');
  });

  it('says so on stderr when it cannot write, goes on, and recovers', async () => {
    const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    mkdirSync(join(dir, 'combined.log')); // a folder in the way: opening it fails
    at('2026-03-02T08:00:00Z');
    lastLineAt('combined.log', '2026-03-02T08:00:00Z');
    const s = open();
    await line(s, 'lost');
    await line(s, 'lost too');
    expect(said).toHaveBeenCalledTimes(1);
    expect(String(said.mock.calls[0][0])).toContain('LOG FILE NOT WRITTEN');
    rmSync(join(dir, 'combined.log'), { recursive: true });
    await line(s, 'back');
    expect(readFileSync(join(dir, 'combined.log'), 'utf8')).toBe('back\n');
  });
});

describe('initLogger with files', () => {
  afterEach(() => { initLogger(); });

  it('writes JSON lines at once, errors to both files, and logs each removal', async () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(console._stderr as NodeJS.WriteStream, 'write').mockReturnValue(true);
    writeFileSync(join(dir, 'combined-2001-01-01.log'), 'x');
    initLogger({ level: 'info', dir, keep_days: 5 });
    getLogger().info('a:line', { caller: 'x' });
    getLogger().error('b:line');
    await new Promise((r) => setTimeout(r, 30));
    const lines = readFileSync(join(dir, 'combined.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => l.message)).toEqual(['a:line', 'b:line', 'log:removed']);
    expect(lines[0]).toMatchObject({ level: 'info', caller: 'x' });
    expect(lines[2]).toMatchObject({ files: ['combined-2001-01-01.log'], keep_days: 5 });
    expect(readFileSync(join(dir, 'error.log'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect(logFolderBytes(dir)).toBeGreaterThan(50);
    expect(logFolderBytes(join(dir, 'nowhere'))).toBe(0);
  });
});
