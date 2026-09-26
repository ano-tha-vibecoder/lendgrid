import type { ErrorCode } from '@lendgrid/schemas';

/** Domain error rendered as RFC 9457 problem+json by ProblemFilter. `code` is part of the API contract. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    readonly title: string,
    readonly detail?: string,
    readonly errors?: { path: string; message: string }[],
    readonly headers?: Record<string, string>,
  ) {
    super(detail ?? title);
    this.name = 'AppError';
  }
}
