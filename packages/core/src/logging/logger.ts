import pino from 'pino';
import type { Logger } from '../ports';
import { redactObject, redact } from './redact';

class PinoLogger implements Logger {
  constructor(private readonly p: pino.Logger) {}
  private log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, ctx?: object) {
    this.p[level](ctx ? redactObject(ctx) : {}, redact(msg));
  }
  debug(msg: string, ctx?: object) { this.log('debug', msg, ctx); }
  info(msg: string, ctx?: object) { this.log('info', msg, ctx); }
  warn(msg: string, ctx?: object) { this.log('warn', msg, ctx); }
  error(msg: string, ctx?: object) { this.log('error', msg, ctx); }
  child(bindings: object): Logger { return new PinoLogger(this.p.child(redactObject(bindings))); }
}

export function createLogger(opts: { level?: string; name?: string } = {}): Logger {
  return new PinoLogger(pino({ level: opts.level ?? 'info', name: opts.name ?? 'gitvault', base: { pid: process.pid } }));
}

/** Logger that discards everything; for tests. */
export const silentLogger: Logger = {
  debug() {}, info() {}, warn() {}, error() {},
  child() { return silentLogger; },
};
