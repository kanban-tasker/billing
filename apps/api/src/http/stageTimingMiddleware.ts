import type { NextFunction, Request, Response } from 'express';
import type { LoggerService } from '../logging/LoggerService.js';
import { stageTimingDiagnostics, type FinishTiming, type StageTimingDiagnostics, type TimingOperation } from '../telemetry/StageTimingDiagnostics.js';
import type { RequestWithId } from './requestIdMiddleware.js';

export function stageTimingMiddleware(logger: LoggerService, diagnostics: StageTimingDiagnostics = stageTimingDiagnostics) {
  diagnostics.bindLogger(logger);
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!diagnostics.enabled) {
      next();
      return;
    }

    const identity = requestIdentity(req, diagnostics);
    if (!identity) {
      next();
      return;
    }

    diagnostics.runRequest(identity.operation, identity.requestId, finish => {
      observeResponse(res, finish, diagnostics);
      next();
    });
  };
}

function requestIdentity(req: Request, diagnostics: StageTimingDiagnostics) {
  try {
    return { operation: operation(req.method, req.path), requestId: (req as RequestWithId).requestId };
  } catch {
    diagnostics.observationUnavailable();
    return undefined;
  }
}

function observeResponse(res: Response, finish: FinishTiming, diagnostics: StageTimingDiagnostics): void {
  const detach = () => {
    for (const [event, handler] of [['finish', completed], ['close', closed]] as const) {
      try {
        res.removeListener(event, handler);
      } catch {
        diagnostics.observationUnavailable();
      }
    }
  };
  const completed = () => {
    detach();
    try {
      const status = res.statusCode;
      finish(status >= 400 ? 'failed' : 'success', status);
    } catch {
      diagnostics.observationUnavailable();
      finish('unobserved');
    }
  };
  const closed = () => {
    detach();
    finish('aborted');
  };

  try {
    res.once('finish', completed);
    res.once('close', closed);
  } catch {
    diagnostics.observationUnavailable();
    detach();
    finish('unobserved');
  }
}

function operation(method: string, path: string): TimingOperation {
  if (method === 'POST' && path === '/oauth/token') return 'oauth-token';
  if (method !== 'GET') return 'other';
  if (path === '/internal/plans') return 'plans';
  if (/^\/internal\/billing-status\/[^/]+$/.test(path)) return 'status';
  if (/^\/internal\/entitlements\/[^/]+$/.test(path)) return 'entitlements';
  if (/^\/internal\/usage\/summary\/[^/]+$/.test(path)) return 'usage-summary';
  return 'other';
}
