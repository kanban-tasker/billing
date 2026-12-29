import { expect } from 'chai';
import { play, playPolicy } from '../../../../../fixtures/storeProfile.js';
import sinon from 'sinon';
import { createBillingConfigServiceFromObject } from '../../../../../../src/config.js';
import type { LoggerService } from '../../../../../../src/logging/LoggerService.js';
import type { GooglePlayPublisher } from '../../../../../../src/modules/google-play/domain/GooglePlayPublisher.js';
import {
  GooglePlayAuthorityReadiness,
  validateGooglePlayAuthority
} from '../../../../../../src/modules/google-play/infrastructure/publisher/GooglePlayAuthorityReadiness.js';

describe('GooglePlayAuthorityReadiness', () => {
  const logger = (): sinon.SinonStubbedInstance<LoggerService> => ({
    debug: sinon.stub(),
    info: sinon.stub(),
    warn: sinon.stub(),
    error: sinon.stub()
  });

  it('does not contact Publisher when validation is not requested', async () => {
    const readiness = new GooglePlayAuthorityReadiness();
    const publisherFactory = sinon.stub();
    const config = createBillingConfigServiceFromObject({});

    await validateGooglePlayAuthority({ config, readiness, publisherFactory, logger: logger() });

    expect(readiness.status).to.equal('not_requested');
    expect(publisherFactory.called).to.equal(false);
  });

  for (const environment of ['production', 'staging'] as const) {
    const binding = play[environment];
    const authority = () => createBillingConfigServiceFromObject({
      ...playPolicy(environment),
      googlePlay: { ...binding, enabled: false, environment, authorityValidation: { enabled: true } }
    });

    it('marks ' + environment + ' authority ready after one read-only Publisher request', async () => {
      const readiness = new GooglePlayAuthorityReadiness();
      const listVoidedPurchases = sinon.stub().resolves([]);
      const publisher = { listVoidedPurchases } as unknown as GooglePlayPublisher;
      const config = authority();

      await validateGooglePlayAuthority({
        config,
        readiness,
        publisherFactory: () => publisher,
        logger: logger(),
        now: () => new Date('2026-08-30T12:00:00Z')
      });

      expect(readiness.status).to.equal('ready');
      expect(config.getBoolean('googlePlay.enabled')).to.equal(false);
      expect(listVoidedPurchases.calledOnce).to.equal(true);
      expect(listVoidedPurchases.firstCall.args[0]).to.deep.equal({
        packageName: binding.packageName,
        startTime: new Date('2026-08-30T11:59:59Z')
      });
    });

    it('fails closed in ' + environment + ' without exposing provider details', async () => {
      const readiness = new GooglePlayAuthorityReadiness();
      const log = logger();
      const listVoidedPurchases = sinon.stub().rejects(new Error('sensitive provider response'));
      const publisher = { listVoidedPurchases } as unknown as GooglePlayPublisher;
      const config = authority();

      await validateGooglePlayAuthority({ config, readiness, publisherFactory: () => publisher, logger: log });

      expect(listVoidedPurchases.calledOnce).to.equal(true);
      expect(readiness.status).to.equal('failed');
      expect(log.error.calledOnce).to.equal(true);
      for (const output of [log.info, log.warn, log.error, log.debug]) {
        expect(JSON.stringify(output.args)).not.to.contain('sensitive provider response');
      }
    });
  }
});
