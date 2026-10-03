import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import type { Problem } from '@lendgrid/schemas';
import { AppError } from './app-error.js';

const TYPE_BASE = 'https://docs.lendgrid.co.zw/errors/';

/** Renders every error as application/problem+json with a stable `code` (docs/07-API-SPEC.md §1). */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger('ProblemFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    let problem: Problem;
    if (exception instanceof AppError) {
      problem = {
        type: TYPE_BASE + exception.code.toLowerCase(),
        title: exception.title,
        status: exception.status,
        code: exception.code,
        ...(exception.detail ? { detail: exception.detail } : {}),
        ...(exception.errors ? { errors: exception.errors } : {}),
      };
      for (const [k, v] of Object.entries(exception.headers ?? {})) res.setHeader(k, v);
    } else if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const notFound = status === 404;
      problem = {
        type: TYPE_BASE + (notFound ? 'not_found' : 'http_error'),
        title: notFound ? 'Not found' : exception.message,
        status,
        code: notFound ? 'NOT_FOUND' : status === 400 ? 'VALIDATION_FAILED' : 'INTERNAL',
      };
    } else {
      // Log the class and stack frames only: driver messages can contain query parameters (PII),
      // and the first line of `stack` repeats the message.
      const frames = exception instanceof Error ? (exception.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).join('\n') : '';
      this.logger.error(exception instanceof Error ? `Unhandled ${exception.name}` : 'Unhandled non-Error exception', frames);
      problem = { type: TYPE_BASE + 'internal', title: 'Internal server error', status: 500, code: 'INTERNAL' };
    }
    res.status(problem.status).type('application/problem+json').json(problem);
  }
}
