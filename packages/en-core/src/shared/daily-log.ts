// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
/**
 * Log files that are evidence, not scrap paper.
 *
 * One file for each UTC day. The current one always has the plain name
 * (`combined.log`), so a log shipper can follow one path. At the first line of
 * a new day it is renamed to the day it covers (`combined-2026-12-15.log`).
 *
 * Nothing is removed unless `keepDays` is set, and every removal is reported
 * through `onRemoved` so that it leaves a line in the log itself. A size cap
 * that quietly drops the oldest file would let anyone who can make noise push
 * their own traces out.
 *
 * Writes are synchronous: a line is in the file before the request it belongs
 * to goes on, and nothing is lost when the process exits. A write that fails
 * (a full disk, say) must not stop the server or crash it, so it is reported
 * on stderr instead.
 */
import {
  appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';

export interface DailyLogOptions {
  /** Permissions of each file, for example 0o600. */
  mode: number;
  /** Whole days to keep after the day a file covers. null keeps everything. */
  keepDays: number | null;
  onRemoved?: (files: string[]) => void;
  /** For tests. */
  now?: () => Date;
}

const DAY_MS = 86_400_000;
const REPORT_EVERY_MS = 60_000;
const dayOf = (d: Date): string => d.toISOString().slice(0, 10);

export class DailyLogStream extends Writable {
  private fd: number | undefined;
  private day = '';
  private lastReport = 0;
  private readonly path: string;
  private readonly now: () => Date;

  constructor(
    private readonly dir: string,
    private readonly base: string,
    private readonly options: DailyLogOptions,
  ) {
    super();
    this.path = join(dir, `${base}.log`);
    this.now = options.now ?? (() => new Date());
    // At once, not at the first line: an error log may not get one for weeks.
    this.closeToOthers();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    try {
      this.roll();
      appendFileSync(this.fd!, chunk);
    } catch (err) {
      this.report(err);
    }
    done();
  }

  override _final(done: (error?: Error | null) => void): void {
    this.close();
    done();
  }

  private close(): void {
    if (this.fd === undefined) return;
    try { closeSync(this.fd); } catch { /* already closed */ }
    this.fd = undefined;
  }

  /** Make sure the open file is today's. */
  private roll(): void {
    const today = dayOf(this.now());
    if (this.fd !== undefined && this.day === today) return;
    this.close();
    mkdirSync(this.dir, { recursive: true, mode: this.options.mode === 0o600 ? 0o700 : 0o750 });

    // The day a file covers is the day of its last line, not the day this
    // process last looked. Another process on the same folder may have renamed
    // it already: then the plain name is today's file and stays where it is.
    if (existsSync(this.path)) {
      const covers = dayOf(statSync(this.path).mtime);
      try {
        if (covers < today) renameSync(this.path, this.freeName(covers));
      } catch (err) {
        // The file is append-only, or the folder is not ours to change. Both
        // are ways to protect a log. Go on in the same file: a day too many in
        // it is better than a day that is nowhere.
        process.stderr.write(`Could not start a new log file for today, so ${this.path} goes on: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    this.fd = openSync(this.path, 'a', this.options.mode);
    this.day = today;
    // Tidying up must never cost a line. From here on nothing throws.
    this.removeOld();
  }

  /** Every file of this log, the current one and the earlier ones. */
  private ownFiles(): { name: string; covers: string | null }[] {
    const dated = new RegExp(`^${this.base}-(\\d{4}-\\d{2}-\\d{2})(?:-\\d+)?\\.log$`);
    // Files that earlier versions rotated by size carry a number, not a day.
    const numbered = new RegExp(`^${this.base}\\d+\\.log$`);
    const files: { name: string; covers: string | null }[] = [];
    try {
      for (const name of readdirSync(this.dir)) {
        if (name === `${this.base}.log`) { files.push({ name, covers: null }); continue; }
        const day = dated.exec(name)?.[1];
        if (day) files.push({ name, covers: day });
        else if (numbered.test(name)) files.push({ name, covers: dayOf(statSync(join(this.dir, name)).mtime) });
      }
    } catch { /* the folder cannot be read: nothing to tidy */ }
    return files;
  }

  /** Files from an earlier version were readable by every account. */
  private closeToOthers(): void {
    for (const { name } of this.ownFiles()) {
      const path = join(this.dir, name);
      try {
        if ((statSync(path).mode & 0o777) !== this.options.mode) chmodSync(path, this.options.mode);
      } catch (err) {
        process.stderr.write(`Could not set the permissions of ${path}: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  }

  private freeName(day: string): string {
    for (let n = 1; ; n++) {
      const name = join(this.dir, `${this.base}-${day}${n === 1 ? '' : `-${n}`}.log`);
      if (!existsSync(name)) return name;
    }
  }

  private removeOld(): void {
    const { keepDays, onRemoved } = this.options;
    if (keepDays === null) return;
    const oldestKept = dayOf(new Date(this.now().getTime() - keepDays * DAY_MS));
    const removed: string[] = [];
    for (const { name, covers } of this.ownFiles()) {
      if (covers === null || covers >= oldestKept) continue;
      try {
        unlinkSync(join(this.dir, name));
        removed.push(name);
      } catch (err) {
        // Someone may have locked it on purpose, to keep it for an inquiry.
        process.stderr.write(`Could not remove the old log file ${name}: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    if (removed.length > 0) onRemoved?.(removed.sort());
  }

  private report(err: unknown): void {
    this.close();
    const now = Date.now();
    if (now - this.lastReport < REPORT_EVERY_MS) return;
    this.lastReport = now;
    process.stderr.write(
      `LOG FILE NOT WRITTEN: ${this.path}: ${err instanceof Error ? err.message : String(err)}. ` +
      `Lines are missing from this file until it is fixed.\n`,
    );
  }
}

/** Total size in bytes of the `.log` files in a folder. 0 when it cannot be read. */
export function logFolderBytes(dir: string): number {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.log'))
      .reduce((sum, f) => sum + statSync(join(dir, f)).size, 0);
  } catch {
    return 0;
  }
}
