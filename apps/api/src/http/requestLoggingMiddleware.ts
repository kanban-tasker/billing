import type { NextFunction, Request, Response } from 'express';
import type { LoggerService } from '../logging/LoggerService.js';
import type { MetricsService } from '../metrics/MetricsService.js';
import type { RequestWithId } from './requestIdMiddleware.js';
import { isRateLimitFailureReason } from './limiting/RateLimitCounter.js';

function normalizedRoute(req: Request): string {
  if (req.route?.path) {
    return `${req.baseUrl}${String(req.route.path)}`;
  }

  return req.baseUrl || '<unmatched>';
}

export function requestLoggingMiddleware(logger: LoggerService, metrics: MetricsService) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const started = performance.now();
    res.on('finish', () => {
      const durationMs = performance.now() - started;
      const route = normalizedRoute(req);
      const meta = {
        method: req.method,
        route,
        statusCode: res.statusCode,
        durationMs: Math.round(durationMs),
        traceId: (req as RequestWithId).requestId,
        ...(typeof res.locals.errorCode === 'string' ? { errorCode: res.locals.errorCode } : {}),
        ...rateLimitFailureMetadata(res)
      };
      metrics.recordHttpRequest({
        method: meta.method,
        route: meta.route,
        statusCode: meta.statusCode,
        durationMs: meta.durationMs
      });
      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
      logger[level]('http.request', meta);
    });
    next();
  };
}

function rateLimitFailureMetadata(res: Response): Record<string, string> {
  try {
    if (res.statusCode !== 503 || res.locals.errorCode !== 'billing_rate_limit_unavailable') return {};
    const reason = res.locals.rateLimitFailureReason;
    return isRateLimitFailureReason(reason) ? { rateLimitFailureReason: reason } : {};
  } catch {
    return {};
  }
}
