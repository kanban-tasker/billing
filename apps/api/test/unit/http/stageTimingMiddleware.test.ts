import { EventEmitter } from 'node:events';
import type { NextFunction, Request, Response } from 'express';
import mocks from 'node-mocks-http';
import { expect } from 'chai';
import sinon from 'sinon';
import { stageTimingMiddleware } from '../../../src/http/stageTimingMiddleware.js';
import { StageTimingDiagnostics } from '../../../src/telemetry/StageTimingDiagnostics.js';
import type { RequestWithId } from '../../../src/http/requestIdMiddleware.js';

describe('stageTimingMiddleware', () => {
  for (const [method, url, operation] of [
    ['POST', '/oauth/token', 'oauth-token'], ['GET', '/internal/plans', 'plans'],
    ['GET', '/internal/billing-status/private-account', 'status'], ['GET', '/internal/entitlements/private-account', 'entitlements'],
    ['GET', '/internal/usage/summary/private-account', 'usage-summary'], ['GET', '/private-url', 'other']
  ] as const) {
    it(`uses fixed operation ${operation} without retaining route values`, () => {
      const events: Record<string, unknown>[] = [];
      const logger = { debug() {}, warn() {}, error() {}, info(_message: string, value?: Record<string, unknown>) { events.push(value!); } };
      const diagnostics = new StageTimingDiagnostics(true);
      const req = mocks.createRequest<Request>({ method, url }) as unknown as RequestWithId;
      req.requestId = '1'.repeat(32);
      const res = mocks.createResponse<Response>({ eventEmitter: EventEmitter });
      stageTimingMiddleware(logger, diagnostics)(req, res, (() => { res.status(503).json({ code: 'fixed' }); }) as NextFunction);
      expect(events).to.have.length(1);
      expect(events[0]).to.include({ operation, stage: 'request', outcome: 'failed', statusCode: 503 });
      expect(JSON.stringify(events)).not.to.contain('private');
      expect(res.listenerCount('close')).to.equal(0);
    });
  }

  it('records aborted request coverage without cancelling or completing in-flight work', () => {
    const events: Record<string, unknown>[] = [];
    const diagnostics = new StageTimingDiagnostics(true);
    const req = mocks.createRequest<Request>({ method: 'GET', url: '/internal/plans' }) as unknown as RequestWithId;
    req.requestId = '1'.repeat(32);
    const res = mocks.createResponse<Response>({ eventEmitter: EventEmitter });
    const logger = { debug() {}, warn() {}, error() {}, info(_message: string, value?: Record<string, unknown>) { events.push(value!); } };
    let completed = false;
    stageTimingMiddleware(logger, diagnostics)(req, res, (() => {
      const query = diagnostics.start('query-execution', 'financial');
      res.emit('close');
      expect(completed).to.equal(false);
      completed = true;
      query?.('success');
    }) as NextFunction);
    expect(events[0]).to.include({ outcome: 'aborted', diagnosticCoverage: 'pending', pendingStages: 1 });
    expect(events[1]).to.include({ afterRequestEnd: true, outcome: 'success' });
    expect(res.listenerCount('finish')).to.equal(0);
  });

  it('does not alter business dispatch when request getters or response registration fail', () => {
    const logger = { debug() {}, warn() {}, error() {}, info() {} };
    const diagnostics = new StageTimingDiagnostics(true);
    const req = mocks.createRequest<Request>() as unknown as RequestWithId;
    req.requestId = '1'.repeat(32);
    const res = mocks.createResponse<Response>({ eventEmitter: EventEmitter });
    const next = sinon.spy();
    Object.defineProperty(req, 'path', { get() { throw new Error('private route'); } });
    stageTimingMiddleware(logger, diagnostics)(req, res, next);
    expect(next.calledOnce).to.equal(true);

    const safeRequest = mocks.createRequest<Request>() as unknown as RequestWithId;
    safeRequest.requestId = '2'.repeat(32);
    const once = sinon.stub(res, 'once').throws(new Error('private observer'));
    try {
      stageTimingMiddleware(logger, diagnostics)(safeRequest, res, next);
      expect(next.calledTwice).to.equal(true);
    } finally {
      once.restore();
    }
  });

  it('never retries business dispatch after a synchronous business failure', () => {
    const logger = { debug() {}, warn() {}, error() {}, info() {} };
    const req = mocks.createRequest<Request>() as unknown as RequestWithId;
    req.requestId = '1'.repeat(32);
    const res = mocks.createResponse<Response>({ eventEmitter: EventEmitter });
    const failure = new Error('private business failure');
    const next = sinon.stub().throws(failure);
    expect(() => stageTimingMiddleware(logger, new StageTimingDiagnostics(true))(req, res, next)).to.throw(failure);
    expect(next.calledOnce).to.equal(true);
  });
});
