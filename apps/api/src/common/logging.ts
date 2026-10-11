import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { LoggerService, LogLevel } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/**
 * Logging that is safe to ship to a third-party log store (CLAUDE.md rule 7: no PII in logs).
 * Every line passes through `redact`, which masks emails, phone numbers, national ID numbers,
 * long digit runs (account numbers) and bearer/refresh tokens. Ids (UUIDs) are kept: they are
 * how operators trace a request without seeing who it was about.
 */

// (?<![\w-]) / (?![\w-]) keep these from matching inside UUIDs and other identifiers.
const PATTERNS: [RegExp, string][] = [
  [/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[jwt]'],
  [/esms_(?:live|test)_[\w-]+/g, '[esms-key]'],
  // Africala tokens have no prefix: mask the value wherever it appears as a field or query parameter.
  [/("?apiToken"?\s*[:=]\s*"?)[^"&\s,}]+/gi, '$1[api-token]'],
  [/[0-9a-f]{8}-[0-9a-f-]{27}\.[0-9a-f]{8}-[0-9a-f-]{27}\.[\w-]+/gi, '[refresh-token]'],
  [/[\w.%+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi, '[email]'],
  [/(?<![\w-])\d{2}[- ]?\d{6,7}[- ]?[a-z][- ]?\d{2}(?![\w-])/gi, '[national-id]'],
  [/(?<![\w-])(?:\+?263|0)[ -]?7\d(?:[ -]?\d){7}(?![\w-])/g, '[phone]'],
  [/(?<![\w-])\d{9,}(?![\w-])/g, '[number]'],
];

export function redact(text: string): string {
  return PATTERNS.reduce((s, [re, mask]) => s.replace(re, mask), text);
}

interface RequestContext {
  requestId: string;
}

const context = new AsyncLocalStorage<RequestContext>();

export const currentRequestId = (): string | undefined => context.getStore()?.requestId;

const REQUEST_ID = /^[\w-]{8,64}$/;

/**
 * Assigns a request id (reusing a well-formed inbound X-Request-Id from the proxy), echoes it in the
 * response, and logs one line per request. Only the route pattern is logged, never the query string,
 * body or headers, since those carry PII.
 */
export function requestLogging(logger: LoggerService) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const inbound = req.get('x-request-id');
    const requestId = inbound && REQUEST_ID.test(inbound) ? inbound : randomUUID();
    res.setHeader('X-Request-Id', requestId);
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const principal = (req as Request & { principal?: { tenantId: string; userId: string } }).principal;
      const route = req.route ? `${req.baseUrl}${(req.route as { path: string }).path}` : 'unmatched';
      const entry = {
        msg: 'request',
        requestId,
        method: req.method,
        route,
        status: res.statusCode,
        durationMs: Number((process.hrtime.bigint() - started) / 1000n) / 1000,
        ...(principal ? { tenantId: principal.tenantId, userId: principal.userId } : {}),
      };
      if (res.statusCode >= 500) logger.error(entry);
      else logger.log(entry);
    });
    context.run({ requestId }, next);
  };
}

/** One JSON object per line on stdout (stderr for errors), every string redacted. */
export class JsonLogger implements LoggerService {
  private readonly enabled: Set<LogLevel>;

  constructor(
    levels: LogLevel[] = ['log', 'warn', 'error', 'fatal'],
    private readonly write: (line: string, level: LogLevel) => void = (line, level) =>
      (level === 'error' || level === 'fatal' ? process.stderr : process.stdout).write(line + '\n'),
  ) {
    this.enabled = new Set(levels);
  }

  log(message: unknown, ...params: unknown[]): void {
    this.emit('log', message, params);
  }
  warn(message: unknown, ...params: unknown[]): void {
    this.emit('warn', message, params);
  }
  /** Nest calls error(message, stack?, context?). */
  error(message: unknown, ...params: unknown[]): void {
    this.emit('error', message, params, true);
  }
  fatal(message: unknown, ...params: unknown[]): void {
    this.emit('fatal', message, params, true);
  }
  debug(message: unknown, ...params: unknown[]): void {
    this.emit('debug', message, params);
  }
  verbose(message: unknown, ...params: unknown[]): void {
    this.emit('verbose', message, params);
  }
  setLogLevels(levels: LogLevel[]): void {
    this.enabled.clear();
    for (const l of levels) this.enabled.add(l);
  }

  private emit(level: LogLevel, message: unknown, params: unknown[], withStack = false): void {
    if (!this.enabled.has(level)) return;
    const rest = [...params];
    const ctx = rest.length && typeof rest[rest.length - 1] === 'string' ? (rest.pop() as string) : undefined;
    const stack = withStack && typeof rest[0] === 'string' ? (rest.shift() as string) : undefined;
    const body =
      message instanceof Error
        ? { msg: message.name, stack: message.stack }
        : typeof message === 'object' && message !== null
          ? (message as Record<string, unknown>)
          : { msg: String(message) };
    const requestId = currentRequestId();
    const line = JSON.stringify({
      time: new Date().toISOString(),
      level,
      ...(ctx ? { context: ctx } : {}),
      ...(requestId ? { requestId } : {}),
      ...body,
      ...(stack ? { stack } : {}),
    });
    this.write(redact(line), level);
  }
}
