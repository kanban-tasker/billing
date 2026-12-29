import 'reflect-metadata';
import { expect } from 'chai';
import type { Request, Response } from 'express';
import mocks from 'node-mocks-http';
import sinon from 'sinon';
import express from 'express';
import request from 'supertest';
import { OAuthController } from '../../../../../../src/modules/service-auth/infrastructure/http/OAuthController.js';
import { OAuthService } from '../../../../../../src/modules/service-auth/application/OAuthService.js';
import { stageTimingDiagnostics, StageTimingDiagnostics } from '../../../../../../src/telemetry/StageTimingDiagnostics.js';
import { stageTimingMiddleware } from '../../../../../../src/http/stageTimingMiddleware.js';
import { requestIdMiddleware } from '../../../../../../src/http/requestIdMiddleware.js';

describe('OAuthController', () => {
  afterEach(() => sinon.restore());
  describe('token', () => {
    it('times token issuance at the HTTP boundary without changing credentials or response', async () => {
      const oauth = sinon.createStubInstance(OAuthService);
      const response = { access_token: 'private-fixture-token', token_type: 'Bearer', expires_in: 60, scope: 'billing.plans.read' };
      oauth.issueToken.resolves(response);
      const measurement = sinon.spy(stageTimingDiagnostics, 'measure');
      const req = mocks.createRequest<Request>({ method: 'POST', body: {
        grant_type: 'client_credentials', client_id: 'private-client', client_secret: 'private-secret', scope: 'billing.plans.read'
      } });
      const res = mocks.createResponse<Response>();
      await new OAuthController(oauth).token(req, res);
      expect(measurement.calledOnce).to.equal(true);
      expect(measurement.firstCall.args[0]).to.equal('service-auth');
      expect(oauth.issueToken.calledOnce).to.equal(true);
      expect(res._getJSONData()).to.deep.equal(response);
    });

    it('correlates the actual OAuth HTTP adapter request and issuance stage without credential metadata', async () => {
      const oauth = sinon.createStubInstance(OAuthService);
      oauth.issueToken.resolves({ access_token: 'private-token', token_type: 'Bearer', expires_in: 60, scope: 'billing.plans.read' });
      const events: Record<string, unknown>[] = [];
      const logger = { debug() {}, warn() {}, error() {}, info(_message: string, meta?: Record<string, unknown>) { events.push(meta!); } };
      const diagnostics = new StageTimingDiagnostics(true);
      sinon.stub(stageTimingDiagnostics, 'measure').callsFake(diagnostics.measure.bind(diagnostics));
      const controller = new OAuthController(oauth);
      const app = express();
      app.use(express.json(), requestIdMiddleware, stageTimingMiddleware(logger, diagnostics));
      app.post('/oauth/token', (req, res, next) => { controller.token(req, res).catch(next); });
      await request(app).post('/oauth/token').send({ grant_type: 'client_credentials', client_id: 'private-client',
        client_secret: 'private-secret', scope: 'billing.plans.read' }).expect(200);

      expect(events.map(event => event.stage)).to.deep.equal(['service-auth', 'request']);
      expect(events.every(event => event.operation === 'oauth-token')).to.equal(true);
      expect(events[0]?.requestId).to.equal(events[1]?.requestId);
      expect(JSON.stringify(events)).not.to.contain('private');
      expect(oauth.issueToken.calledOnce).to.equal(true);
    });
  });
});
