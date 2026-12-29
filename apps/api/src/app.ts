import { drainState } from './hosting/DrainState.js';
import { createIpLimiter } from './http/rateLimits.js';
import compression from 'compression';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import type { Container } from 'inversify';
import { configService } from './config.js';
import { container as defaultContainer } from './di/inversify.config.js';
import { TYPES } from './di/types.js';
import { createErrorHandler, HttpError, notFound, serviceUnavailable } from './http/errors.js';
import { requestIdMiddleware } from './http/requestIdMiddleware.js';
import { requestLoggingMiddleware } from './http/requestLoggingMiddleware.js';
import { stageTimingMiddleware } from './http/stageTimingMiddleware.js';
import { configureTrustedProxy } from './http/trustedProxy.js';
import type { LoggerService } from './logging/LoggerService.js';
import type { MetricsService } from './metrics/MetricsService.js';
import {
  createApiRouter,
  createAppleRouter,
  createMetronomeRouter,
  createPayPalRouter,
  createStripeRouter
} from './router.js';

export function createApp(container: Container = defaultContainer) {
  const app = express();
  const logger = container.get<LoggerService>(TYPES.LoggerService);
  const metrics = container.get<MetricsService>(TYPES.MetricsService);
  configureTrustedProxy(app, configService.getString('nodeEnv'), configService.getNumber('http.trustProxyHops'));

  app.use(requestIdMiddleware);
  app.use(stageTimingMiddleware(logger));
  app.use(requestLoggingMiddleware(logger, metrics));
  app.use(helmet());
  app.use(compression());
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || configService.getStringArray('http.corsOrigins').includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new HttpError(403, 'Forbidden', 'Origin is not allowed.', 'cors_origin_denied'));
      },
      exposedHeaders: ['Retry-After'],
      credentials: true
    })
  );
  app.get('/live', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'ok' });
  });
  app.use((_req, res, next) => {
    if (!drainState.draining) return next();
    res.setHeader('Retry-After', '30');
    res.setHeader('Cache-Control', 'no-store');
    serviceUnavailable('Billing is shutting down. Please retry later.', 'billing_draining');
  });

  app.use(
    '/stripe',
    createIpLimiter(configService.getNumber('rateLimits.notifications'), 'stripe-notifications'),
    express.raw({ type: 'application/json' }),
    createStripeRouter(container)
  );
  app.use(
    '/paypal',
    createIpLimiter(configService.getNumber('rateLimits.notifications'), 'paypal-notifications'),
    express.raw({ type: 'application/json' }),
    createPayPalRouter(container)
  );
  app.use(
    '/apple',
    createIpLimiter(configService.getNumber('rateLimits.notifications'), 'apple-notifications'),
    express.raw({ type: 'application/json' }),
    createAppleRouter(container)
  );
  app.use(
    '/metronome',
    createIpLimiter(configService.getNumber('rateLimits.notifications'), 'metronome-notifications'),
    express.raw({ type: 'application/json' }),
    createMetronomeRouter(container)
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false }));
  app.use(createApiRouter(container));
  app.use((_req, _res) => notFound());
  app.use(createErrorHandler(logger, configService.getString('nodeEnv') !== 'production'));

  return app;
}
