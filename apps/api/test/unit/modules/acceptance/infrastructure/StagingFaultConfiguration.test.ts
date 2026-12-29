import { expect } from 'chai';
import { managed } from '../../../../fixtures/storeProfile.js';
import { StagingFaultConfiguration } from '../../../../../src/modules/acceptance/infrastructure/StagingFaultConfiguration.js';

describe('StagingFaultConfiguration', () => {
  it('starts without a fault configured', () => {
    expect(StagingFaultConfiguration.read({}, 'https://billing.example')).to.equal(undefined);
  });

  const now = Date.parse('2026-08-30T12:00:00Z');
  const rule = {
    ruleId: 'e7b1dbe2-b1d1-4bb3-aac0-5b0676eec375', kind: 'provider-recovery-pause',
    expiresAt: new Date(now + 60_000).toISOString(), providerEventId: 17, provider: 'stripe', pauseSeconds: 60
  };
  const settings = {
    BILLING_STAGING_ACCEPTANCE_RULE: JSON.stringify(rule),
    WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true'
  };
  for (const topology of ['single', 'multi'] as const) {
    it('rejects hosted fault settings on an unapproved site for ' + topology + ' instances', () => {
      const refusal = topology === 'multi' ? 'multi-instance' : 'approved Staging site';
      expect(() => StagingFaultConfiguration.read(settings, 'https://preview.example', now, topology))
        .to.throw(managed ? refusal : 'unavailable');
    });
  }

  if (managed) {
    const approved = { ...settings, WEBSITE_SITE_NAME: managed.stagingSite };
    const origin = new URL(managed.play.staging.pubSubAudience).origin;
    const other = new URL(managed.play.production.pubSubAudience).origin;
    it('requires the designated site, durable storage and a single worker topology', () => {
      expect(StagingFaultConfiguration.read(approved, origin, now)).to.deep.equal(rule);
      expect(StagingFaultConfiguration.read(approved, origin, now + 60_000)).to.equal(undefined);
      expect(() => StagingFaultConfiguration.read(approved, other, now)).to.throw('approved Staging site');
      expect(() => StagingFaultConfiguration.read(settings, origin, now)).to.throw('approved Staging site');
      expect(() => StagingFaultConfiguration.read({ ...approved, WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'false' }, origin, now))
        .to.throw('persistent storage');
      expect(() => StagingFaultConfiguration.read(approved, origin, now, 'multi')).to.throw('multi-instance');
    });
  }
});
