import { rateLimitStore } from './limiting/RateLimitStorage.js';
import rateLimit from 'express-rate-limit';
import type { NextFunction, Request, Response } from 'express';
import { badRequest, HttpError, problem } from './errors.js';
import type { ServiceRequest } from '../modules/service-auth/infrastructure/http/AuthenticatedRequests.js';

export function createIpLimiter(limit: number, budget = 'source-ip') {
  return rateLimit({
    store: rateLimitStore(budget),
    windowMs: 60_000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) =>
      problem(
        req,
        res,
        new HttpError(
          429,
          'Too Many Requests',
          'Billing request budget exceeded. Retry after the indicated delay.',
          'billing_rate_limited'
        )
      )
  });
}

export function createAuthenticatedLimiter(
  limits: { service: number; account: number; catalog: number },
  reservationAccount: (product: string, reservationId: string) => Promise<string | undefined>,
  checkoutAccount: (product: string, provider: string, sessionId: string) => Promise<string>
) {
  const partitions = new WeakMap<Request, string>();
  const make = (budget: string, limit: number, key: (req: Request) => string) =>
    rateLimit({
      store: rateLimitStore(budget),
      windowMs: 60_000,
      limit,
      keyGenerator: key,
      standardHeaders: true,
      legacyHeaders: false,
      handler: (req, res) =>
        problem(
          req,
          res,
          new HttpError(
            429,
            'Too Many Requests',
            'Billing request budget exceeded. Retry after the indicated delay.',
            'billing_rate_limited'
          )
        )
    });
  const serviceKey = (req: Request) => {
    const identity = (req as ServiceRequest).serviceIdentity;
    return JSON.stringify([identity.issuer, identity.clientId, identity.productCode]);
  };
  const service = make('service', limits.service, serviceKey);
  const account = make('account', limits.account, (req) => partitions.get(req)!);
  const catalog = make('catalog', limits.catalog, serviceKey);
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const identity = (req as ServiceRequest).serviceIdentity;
      let accountId: unknown = req.params.accountId ?? req.body?.accountId;
      if (req.baseUrl === '/internal/usage' && ['/commit', '/release'].includes(req.path)) {
        const reservation = req.body?.reservationId;
        if (typeof reservation !== 'string' || reservation.length < 1 || reservation.length > 255)
          badRequest('Invalid reservation id.');
        accountId = await reservationAccount(identity.productCode, reservation);
      }
      if (req.baseUrl === '/internal' && req.path === '/checkout-session/finalize') {
        const { provider, providerSessionId } = req.body ?? {};
        if (
          !['stripe', 'paypal'].includes(provider) ||
          typeof providerSessionId !== 'string' ||
          providerSessionId.length < 1 ||
          providerSessionId.length > 255
        )
          badRequest('Invalid checkout identity.');
        const owner = await checkoutAccount(identity.productCode, provider, providerSessionId);
        if (accountId !== undefined && accountId !== owner) badRequest('Checkout account does not match.');
        accountId = owner;
      }
      if (
        accountId !== undefined &&
        (typeof accountId !== 'string' ||
          accountId.length < 1 ||
          accountId.length > 255 ||
          [...accountId].some((character) => character.charCodeAt(0) < 32))
      ) {
        badRequest('Invalid account id.');
      }
      if (typeof accountId === 'string') partitions.set(req, JSON.stringify([identity.productCode, accountId]));
      service(req, res, (error) => {
        if (error) return next(error);
        if (typeof accountId === 'string') return account(req, res, next);
        if (req.method === 'GET' && req.path === '/plans') return catalog(req, res, next);
        next();
      });
    } catch (error) {
      next(error);
    }
  };
}
