import { RateLimitStoreUnavailable } from './limiting/RateLimitCounter.js';
import type { ErrorRequestHandler, Request, Response } from 'express';
import type { LoggerService } from '../logging/LoggerService.js';
import type { RequestWithId } from './requestIdMiddleware.js';
import { safeErrorMetadata } from '../telemetry/SafeTelemetry.js';

const SAFE_HTTP_ERROR_CODE = /^[a-z][a-z0-9_]{0,79}$/;

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly title: string,
    public readonly detail?: string,
    public readonly code?: string,
    public readonly retryAfterSeconds?: number
  ) {
    super(detail ?? title);
  }
}

export function badRequest(detail: string, code?: string): never {
  throw new HttpError(400, 'Bad Request', detail, code);
}

export function conflict(detail: string, code?: string): never {
  throw new HttpError(409, 'Conflict', detail, code);
}

export function unauthorized(detail = 'Authentication is required.'): never {
  throw new HttpError(401, 'Unauthorized', detail);
}

export function forbidden(detail = 'You are not authorized for this resource.', code?: string): never {
  throw new HttpError(403, 'Forbidden', detail, code);
}

export function notFound(detail = 'The requested resource was not found.', code?: string): never {
  throw new HttpError(404, 'Not Found', detail, code);
}

export function serviceUnavailable(detail: string, code?: string): never {
  throw new HttpError(503, 'Service Unavailable', detail, code);
}

export function problem(req: Request, res: Response, error: HttpError): void {
  if ((error.status === 429 || error.status === 503) && Number.isSafeInteger(error.retryAfterSeconds) && error.retryAfterSeconds! > 0) {
    res.setHeader('Retry-After', String(error.retryAfterSeconds));
  }
  res.status(error.status).json({
    type: `https://httpstatuses.com/${error.status}`,
    title: error.title,
    status: error.status,
    detail: error.detail,
    code: error.code,
    instance: requestPath(req),
    traceId: (req as RequestWithId).requestId
  });
}

function requestPath(req: Request): string {
  const originalUrl = req.originalUrl || req.url;
  const queryStart = originalUrl.indexOf('?');
  return queryStart >= 0 ? originalUrl.slice(0, queryStart) : originalUrl;
}

export function createErrorHandler(logger: LoggerService, _includeErrorDetails: boolean): ErrorRequestHandler {
  return (err, req, res, _next) => {
    if (err instanceof RateLimitStoreUnavailable) {
      const errorCode = 'billing_rate_limit_unavailable';
      res.locals.errorCode = errorCode;
      res.locals.rateLimitFailureReason = RateLimitStoreUnavailable.reasonOf(err);
      res.setHeader('Retry-After', '5');
      problem(
        req,
        res,
        new HttpError(
          503,
          'Service Unavailable',
          'Billing request budgets are temporarily unavailable. Retry after the indicated delay.',
          errorCode
        )
      );
      return;
    }
    if (err instanceof HttpError) {
      const errorCode = safeHttpErrorCode(err.code);
      if (errorCode) res.locals.errorCode = errorCode;
      problem(req, res, err);
      return;
    }

    const safeMeta: Record<string, unknown> = {
      traceId: (req as RequestWithId).requestId,
      operation: 'http-request',
      outcome: 'failed',
      ...safeErrorMetadata(err)
    };
    logger.error('Unhandled HTTP request error.', safeMeta);
    problem(req, res, new HttpError(500, 'Internal Server Error', 'An unexpected error occurred.'));
  };
}

function safeHttpErrorCode(value: string | undefined): string | undefined {
  return value && SAFE_HTTP_ERROR_CODE.test(value) ? value : undefined;
}
