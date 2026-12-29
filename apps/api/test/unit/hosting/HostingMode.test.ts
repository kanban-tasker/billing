import { expect } from 'chai';
import type { ConfigService } from '@gaia-framework/config';
import { createBillingConfigServiceFromObject } from '../../../src/config.js';
import { getHostingMode, isActiveHostingMode, shouldRunStartupMigrations } from '../../../src/hosting/HostingMode.js';

describe('HostingMode', () => {
  it('defaults non-production configurations to active', () => {
    const config = createBillingConfigServiceFromObject({ nodeEnv: 'test' });

    expect(getHostingMode(config)).to.equal('active');
    expect(isActiveHostingMode(config)).to.equal(true);
  });

  it('prevents mutating background ownership in passive mode', () => {
    const config = createBillingConfigServiceFromObject({
      nodeEnv: 'production',
      hosting: { mode: 'passive' }
    });

    expect(getHostingMode(config)).to.equal('passive');
    expect(isActiveHostingMode(config)).to.equal(false);
    expect(shouldRunStartupMigrations(config)).to.equal(false);
  });

  it('allows mutating background ownership only in explicit active mode', () => {
    const config = createBillingConfigServiceFromObject({
      nodeEnv: 'production',
      hosting: { mode: 'active' }
    });

    expect(isActiveHostingMode(config)).to.equal(true);
    expect(shouldRunStartupMigrations(config)).to.equal(true);
  });

  it('fails closed if an unvalidated runtime value reaches the hosting boundary', () => {
    const config = {
      getOptionalString: () => 'unexpected'
    } as unknown as ConfigService;

    expect(() => getHostingMode(config)).to.throw('HOSTING_MODE must be configured as active or passive.');
  });
});
