// Copyright (c) 2026 Nullproof Studio. MIT License — see LICENSE
import { createLogger, format, transports, Logger } from 'winston';
import { DailyLogStream, logFolderBytes } from './daily-log.js';

export interface LoggingConfig {
  level: 'error' | 'warn' | 'info' | 'debug';
  dir: string | null; // null = no file logging (stderr only)
  /** Days of log files to keep. null (the default) keeps all of them. */
  keep_days?: number | null;
  /** Who may read the files: only the server's account, or its group too. */
  readable_by?: 'owner' | 'group';
}

/** Warn at start when the log folder is at least this big. */
const LARGE_LOG_MB = 1024;

const DEFAULT_LOGGING: LoggingConfig = {
  level: 'info',
  dir: null,
};

let _logger: Logger | undefined;
let _productName = 'en-quire';

/**
 * Name of the binary currently running (e.g. "en-quire", "en-scribe"). Used
 * as the stderr log prefix and the leading tag on commit messages and
 * proposal-approval merge messages so git history records which product
 * produced each commit.
 *
 * Each bin sets this via initLogger(config, name) at startup.
 */
export function getProductName(): string {
  return _productName;
}

/**
 * Initialise the global logger.
 * Call once at startup. If `config.dir` is set, logs are also written to files
 * in that directory (combined.log + error.log), one file a day: see
 * daily-log.ts.
 *
 * `name` is the tag that prefixes each stderr line (e.g. "[en-quire]",
 * "[en-scribe]"). Each bin should pass its own so operators can tell which
 * process produced a line when the two MCPs run side by side.
 */
export function initLogger(config: LoggingConfig = DEFAULT_LOGGING, name = 'en-quire'): Logger {
  _productName = name;
  const logTransports: (transports.ConsoleTransportInstance | transports.StreamTransportInstance)[] = [];

  // Always log to stderr (keeps stdout clean for stdio MCP transport)
  logTransports.push(
    new transports.Console({
      stderrLevels: ['error', 'warn', 'info', 'debug'],
      format: format.combine(
        format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
        format.printf(({ timestamp, level, message, ...meta }) => {
          const metaStr = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
          return `[${name}] ${timestamp} ${level}: ${message}${metaStr}`;
        }),
      ),
    }),
  );

  // Optionally log to files
  if (config.dir) {
    const fileFormat = format.combine(
      format.timestamp(),
      format.json(),
    );

    const dir = config.dir;
    const options = {
      mode: config.readable_by === 'group' ? 0o640 : 0o600,
      keepDays: config.keep_days ?? null,
      // Reported on the next turn: this runs inside a write to the logger.
      onRemoved: (files: string[]) => {
        setImmediate(() => _logger?.info('log:removed', { files, keep_days: config.keep_days }));
      },
    };
    logTransports.push(
      new transports.Stream({ stream: new DailyLogStream(dir, 'error', options), level: 'error', format: fileFormat }),
      new transports.Stream({ stream: new DailyLogStream(dir, 'combined', options), format: fileFormat }),
    );
  }

  _logger = createLogger({
    level: config.level,
    transports: logTransports,
  });

  // Files are never dropped for their size, so say when they have grown.
  if (config.dir) {
    const mb = Math.round(logFolderBytes(config.dir) / 1_048_576);
    if (mb >= LARGE_LOG_MB) _logger.warn('log:large', { dir: config.dir, mb, keep_days: config.keep_days ?? 'all' });
  }

  return _logger;
}

/**
 * Get the global logger instance.
 * If not yet initialised, creates a default stderr-only logger.
 */
export function getLogger(): Logger {
  if (!_logger) {
    _logger = initLogger();
  }
  return _logger;
}
