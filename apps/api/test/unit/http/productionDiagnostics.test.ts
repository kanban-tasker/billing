import { expect } from 'chai';
import type { NextFunction, Request, Response } from 'express';
import { EventEmitter } from 'node:events';
import mocks from 'node-mocks-http';
import sinon from 'sinon';
import { createErrorHandler, HttpError } from '../../../src/http/errors.js';
import { RateLimitStoreUnavailable } from '../../../src/http/limiting/RateLimitCounter.js';
import { requestLoggingMiddleware } from '../../../src/http/requestLoggingMiddleware.js';
import { requestIdHeader, requestIdMiddleware, type RequestWithId } from '../../../src/http/requestIdMiddleware.js';
import type { LoggerService } from '../../../src/logging/LoggerService.js';
import type { MetricsService } from '../../../src/metrics/MetricsService.js';
import { configService } from '../../../src/config.js';
import { WinstonLoggerService } from '../../../src/logging/WinstonLoggerService.js';
import { sanitizeLogRecord } from '../../../src/telemetry/SafeAzureMonitorLogRecordProcessor.js';
import type { SdkLogRecord } from '@opentelemetry/sdk-logs';

function createLogger(): sinon.SinonStubbedInstance<LoggerService> {
  return {
    debug: sinon.stub(),
    info: sinon.stub(),
    warn: sinon.stub(),
    error: sinon.stub()
  };
}

function createMetrics(): sinon.SinonStubbedInstance<MetricsService> {
  return {
    recordHttpRequest: sinon.stub(),
    recordOAuthTokenIssued: sinon.stub(),
    recordOAuthFailure: sinon.stub(),
    recordEntitlementCheck: sinon.stub(),
    recordCheckoutCreated: sinon.stub(),
    recordPortalCreated: sinon.stub(),
    recordWebhookEvent: sinon.stub(),
    recordProviderError: sinon.stub()
  };
}

describe('production diagnostics', () => {
  it('accepts only opaque correlation formats from callers', () => {
    const accepted = mocks.createRequest<Request>({
      headers: { [requestIdHeader]: '0123456789abcdef0123456789abcdef' }
    });
    const acceptedResponse = mocks.createResponse<Response>();
    requestIdMiddleware(accepted, acceptedResponse, (() => undefined) as NextFunction);
    expect((accepted as unknown as Request & { requestId: string }).requestId).to.equal('0123456789abcdef0123456789abcdef');

    const untrustedValue = 'customer-email@example.test';
    const rejected = mocks.createRequest<Request>({
      headers: { [requestIdHeader]: untrustedValue }
    });
    const rejectedResponse = mocks.createResponse<Response>();
    requestIdMiddleware(rejected, rejectedResponse, (() => undefined) as NextFunction);
    const generated = (rejected as unknown as Request & { requestId: string }).requestId;
    expect(generated).not.to.equal(untrustedValue);
    expect(generated).to.match(/^[0-9a-f-]{36}$/i);
  });

  it('logs only normalized request metadata without query, headers, or body values', () => {
    const logger = createLogger();
    const metrics = createMetrics();
    const secret = 'sensitive-fixture-value';
    const req = mocks.createRequest<Request>({
      method: 'POST',
      url: `/admin/example?token=${secret}`,
      headers: { authorization: `Bearer ${secret}` },
      body: { providerPayload: secret }
    });
    req.baseUrl = '/admin';
    req.route = { path: '/example' };
    (req as unknown as Request & { requestId: string }).requestId = 'trace-123';
    const res = mocks.createResponse<Response>({ eventEmitter: EventEmitter });

    requestLoggingMiddleware(logger, metrics)(req, res, (() => undefined) as NextFunction);
    res.statusCode = 500;
    res.emit('finish');

    const serialized = JSON.stringify(logger.error.firstCall.args);
    expect(serialized).not.to.contain(secret);
    expect(logger.error.firstCall.args[1]).to.deep.include({
      method: 'POST',
      route: '/admin/example',
      statusCode: 500,
      traceId: 'trace-123'
    });
  });

  it('keeps production error logs and responses free of exception details and query values', () => {
    const logger = createLogger();
    const secret = 'sensitive-fixture-value';
    const req = mocks.createRequest<Request>({
      method: 'GET',
      url: `/boom?token=${secret}`
    });
    (req as unknown as Request & { requestId: string }).requestId = 'trace-456';
    const res = mocks.createResponse<Response>();
    const error = Object.assign(new Error(`provider failed with ${secret}`), { code: secret });

    createErrorHandler(logger, false)(error, req, res, (() => undefined) as NextFunction);

    const serializedLog = JSON.stringify(logger.error.firstCall.args);
    const serializedResponse = JSON.stringify(res._getJSONData());
    expect(serializedLog).not.to.contain(secret);
    expect(serializedResponse).not.to.contain(secret);
    expect(res._getJSONData()).to.include({
      status: 500,
      detail: 'An unexpected error occurred.',
      instance: '/boom',
      traceId: 'trace-456'
    });
  });

  it('reports the complete mounted request path without exposing query values', () => {
    const logger = createLogger();
    const secret = 'sensitive-fixture-value';
    const req = mocks.createRequest<Request>({
      method: 'GET',
      url: `/admin/example?token=${secret}`
    });
    req.originalUrl = `/admin/example?token=${secret}`;
    req.baseUrl = '/admin';
    req.route = { path: '/example' };
    (req as unknown as Request & { requestId: string }).requestId = 'trace-789';
    const res = mocks.createResponse<Response>();

    createErrorHandler(logger, false)(
      new HttpError(400, 'Bad Request', 'The request is invalid.'),
      req,
      res,
      (() => undefined) as NextFunction
    );

    const serializedResponse = JSON.stringify(res._getJSONData());
    expect(serializedResponse).not.to.contain(secret);
    expect(res._getJSONData()).to.include({
      status: 400,
      instance: '/admin/example',
      traceId: 'trace-789'
    });
  });

  it('logs a safe typed HTTP problem code without logging its detail', () => {
    const logger = createLogger();
    const metrics = createMetrics();
    const secret = 'sensitive-fixture-value';
    const req = mocks.createRequest<Request>({ method: 'POST', url: '/purchases/verify' });
    req.baseUrl = '/purchases';
    req.route = { path: '/verify' };
    (req as unknown as Request & { requestId: string }).requestId = 'trace-problem';
    const res = mocks.createResponse<Response>({ eventEmitter: EventEmitter });

    requestLoggingMiddleware(logger, metrics)(req, res, (() => undefined) as NextFunction);
    createErrorHandler(logger, false)(
      new HttpError(409, 'Conflict', `Purchase conflict ${secret}.`, 'google_play_account_mismatch'),
      req,
      res,
      (() => undefined) as NextFunction
    );
    res.emit('finish');

    const serialized = JSON.stringify(logger.warn.firstCall.args);
    expect(serialized).not.to.contain(secret);
    expect(logger.warn.firstCall.args[1]).to.deep.include({
      statusCode: 409,
      traceId: 'trace-problem',
      errorCode: 'google_play_account_mismatch'
    });
  });

  it('logs the fixed unavailable-store code without exposing private failure details', () => {
    const logger = createLogger();
    const metrics = createMetrics();
    const secret = 'private-limiter-fixture-value';
    const req = mocks.createRequest<Request>({
      method: 'GET',
      url: `/internal/plans?key=${secret}`,
      headers: { authorization: `Bearer ${secret}` }
    });
    req.baseUrl = '/internal';
    req.route = { path: '/plans' };
    (req as unknown as Request & { requestId: string }).requestId = 'trace-limiter';
    const res = mocks.createResponse<Response>({ eventEmitter: EventEmitter });
    const error = Object.assign(new RateLimitStoreUnavailable(), {
      message: secret,
      cause: new Error(secret),
      key: secret
    });

    requestLoggingMiddleware(logger, metrics)(req, res, (() => undefined) as NextFunction);
    createErrorHandler(logger, false)(error, req, res, (() => undefined) as NextFunction);

    expect(res._getStatusCode()).to.equal(503);
    expect(res.getHeader('Retry-After')).to.equal('5');
    expect(res._getJSONData()).to.deep.equal({
      type: 'https://httpstatuses.com/503',
      title: 'Service Unavailable',
      status: 503,
      detail: 'Billing request budgets are temporarily unavailable. Retry after the indicated delay.',
      code: 'billing_rate_limit_unavailable',
      instance: '/internal/plans',
      traceId: 'trace-limiter'
    });
    expect(logger.error.calledOnce).to.equal(true);
    expect(logger.error.firstCall.args[0]).to.equal('http.request');
    expect(logger.error.firstCall.args[1]).to.deep.include({
      method: 'GET',
      route: '/internal/plans',
      statusCode: 503,
      traceId: 'trace-limiter',
      errorCode: 'billing_rate_limit_unavailable'
    });
    expect(JSON.stringify(logger.error.firstCall.args)).not.to.contain(secret);
    expect(JSON.stringify(res._getJSONData())).not.to.contain(secret);
  });

  it('does not log an unsafe typed HTTP problem code', () => {
    const logger = createLogger();
    const metrics = createMetrics();
    const req = mocks.createRequest<Request>({ method: 'POST', url: '/purchases/verify' });
    req.baseUrl = '/purchases';
    req.route = { path: '/verify' };
    (req as unknown as Request & { requestId: string }).requestId = 'trace-unsafe';
    const res = mocks.createResponse<Response>({ eventEmitter: EventEmitter });

    requestLoggingMiddleware(logger, metrics)(req, res, (() => undefined) as NextFunction);
    createErrorHandler(logger, false)(
      new HttpError(409, 'Conflict', 'Purchase conflict.', 'customer@example.test'),
      req,
      res,
      (() => undefined) as NextFunction
    );
    res.emit('finish');

    expect(logger.warn.firstCall.args[1]).not.to.have.property('errorCode');
  });

  it('retains only the fixed unavailable reason in the existing error request record', () => {
    const logger = createLogger();
    const req = mocks.createRequest<Request>({ method: 'GET', url: '/internal/plans' });
    const res = mocks.createResponse<Response>({ eventEmitter: EventEmitter });
    const error = new RateLimitStoreUnavailable('lock-timeout');
    Object.assign(error, { message: 'private SQL', cause: 'private token', key: 'private caller' });
    requestLoggingMiddleware(logger, createMetrics())(req, res, (() => undefined) as NextFunction);
    createErrorHandler(logger, false)(error, req, res, (() => undefined) as NextFunction);

    expect(res.statusCode).to.equal(503);
    expect(res.getHeader('Retry-After')).to.equal('5');
    expect(res._getJSONData()).not.to.have.property('rateLimitFailureReason');
    expect(logger.error.calledOnce).to.equal(true);
    expect(logger.error.firstCall.args[1]).to.include({ rateLimitFailureReason: 'lock-timeout' });
    expect(JSON.stringify(logger.error.args)).not.to.contain('private');
  });

  it('does not export a spoofed reason accessor from an unavailable error', () => {
    const logger = createLogger();
    const req = mocks.createRequest<Request>({ method: 'GET', url: '/internal/plans' });
    const res = mocks.createResponse<Response>({ eventEmitter: EventEmitter });
    const error = new RateLimitStoreUnavailable();
    const accessor = sinon.stub().throws(new Error('private getter'));
    Object.defineProperty(error, 'reason', { get: accessor });
    requestLoggingMiddleware(logger, createMetrics())(req, res, (() => undefined) as NextFunction);
    createErrorHandler(logger, false)(error, req, res, (() => undefined) as NextFunction);
    expect(accessor.called).to.equal(false);
    expect(logger.error.firstCall.args[1]).to.include({ rateLimitFailureReason: 'store' });
  });

  it('adds no rate-limit reason to success or ordinary rate-rejection logs and ignores hostile local metadata', () => {
    for (const status of [200, 429, 503]) {
      const logger = createLogger();
      const req = mocks.createRequest<Request>({ method: 'GET' });
      const res = mocks.createResponse<Response>({ eventEmitter: EventEmitter });
      res.statusCode = status;
      res.locals.errorCode = status === 503 ? 'billing_rate_limit_unavailable' : 'rate_limit_exceeded';
      Object.defineProperty(res.locals, 'rateLimitFailureReason', { get() { throw new Error('private getter'); } });
      requestLoggingMiddleware(logger, createMetrics())(req, res, (() => undefined) as NextFunction);
      expect(() => res.emit('finish')).not.to.throw();
      const log = status === 200 ? logger.info : status === 429 ? logger.warn : logger.error;
      expect(log.firstCall.args[1]).not.to.have.property('rateLimitFailureReason');
    }
  });

  it('retains the fixed reason through production Winston JSON and safe Azure log processing', () => {
    const config = sinon.stub(configService, 'getString').callsFake(key => key === 'nodeEnv' ? 'production' : key === 'logging.level' ? 'info' : 'billing-api');
    const output: string[] = [];
    const write = sinon.stub(process.stdout, 'write').callsFake(chunk => { output.push(String(chunk)); return true; });
    try {
      const logger = new WinstonLoggerService();
      const req = mocks.createRequest<Request>({ method: 'GET', url: '/internal/plans' });
      (req as unknown as RequestWithId).requestId = 'a'.repeat(32);
      const res = mocks.createResponse<Response>({ eventEmitter: EventEmitter });
      requestLoggingMiddleware(logger, createMetrics())(req, res, (() => undefined) as NextFunction);
      createErrorHandler(logger, false)(new RateLimitStoreUnavailable('deadline'), req, res, (() => undefined) as NextFunction);
    } finally {
      write.restore();
      config.restore();
    }
    expect(output).to.have.length(1);
    const value = JSON.parse(output[0]!) as Record<string, unknown>;
    const record = { body: value.message, attributes: { ...value },
      setBody(body: unknown) { this.body = body; },
      setAttributes(attributes: Record<string, unknown>) { Object.assign(this.attributes, attributes); }
    };
    sanitizeLogRecord(record as unknown as SdkLogRecord);
    expect(record.body).to.equal('http.request');
    expect(record.attributes).to.include({ errorCode: 'billing_rate_limit_unavailable', rateLimitFailureReason: 'deadline', traceId: 'a'.repeat(32) });
  });
});
