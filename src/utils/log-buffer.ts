// The last lines of the agent's log, kept in memory for GET /api/v1/logs.
import type * as winston from 'winston';
import Transport from 'winston-transport';

export interface LogEntry {
  ts: string;
  level: string;
  message: string;
}

export class LogBuffer {
  private lines: LogEntry[] = [];

  constructor(private readonly capacity = 1000) {}

  push(entry: LogEntry): void {
    this.lines.push(entry);
    if (this.lines.length > this.capacity) this.lines.shift();
  }

  /** The last `n` lines (all of them by default), oldest first. */
  last(n = this.capacity): LogEntry[] {
    return this.lines.slice(-n);
  }
}

/** One buffer per process. */
export const logBuffer = new LogBuffer();

class LogBufferTransport extends Transport {
  constructor(private readonly buffer: LogBuffer) {
    super({ name: 'log-buffer' });
    this.name = 'log-buffer'; // no "legacy transport" warning from winston
  }

  log(info: any, callback: () => void): void {
    const level: string = info.level || 'info';
    const meta = Object.fromEntries(
      Object.entries(info).filter(([k]) => !['level', 'message', 'timestamp', 'splat'].includes(k)),
    );
    const metaText = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
    const ts = info.timestamp || new Date().toISOString().replace('T', ' ').slice(0, 19);
    this.buffer.push({ ts: new Date().toISOString(), level, message: `${ts} [${level}] ${info.message}${metaText}` });
    callback();
  }
}

let installed = false;
/** Sends the logger's lines to the buffer too (once per process). */
export function installLogBuffer(logger: winston.Logger): void {
  if (installed) return;
  installed = true;
  logger.add(new LogBufferTransport(logBuffer));
}
