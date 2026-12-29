import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { managed } from '../../../../fixtures/storeProfile.js';
import { isApprovedReturnDestination } from '../../../../../src/modules/checkout/domain/ReturnDestinationPolicy.js';
const fixture = JSON.parse(readFileSync(new URL('../../../../fixtures/security-return-urls.json', import.meta.url), 'utf8')) as { destinations: string[]; cases: {url: string; allowed: boolean}[] };
describe('ReturnDestinationPolicy', () => {
  describe('isApprovedReturnDestination', () => {
    it('keeps deployed production and staging manifests separate', () => {
      const production = JSON.parse(readFileSync(new URL('../../../../fixtures/return-destinations.production.json', import.meta.url), 'utf8')).example_notes;
      const staging = JSON.parse(readFileSync(new URL('../../../../fixtures/return-destinations.staging.json', import.meta.url), 'utf8')).example_notes;
      expect(isApprovedReturnDestination('https://cloud.notes.example.invalid/account', production)).to.equal(true);
      expect(isApprovedReturnDestination('https://staging.notes.example.invalid/account', production)).to.equal(false);
      expect(isApprovedReturnDestination('org.example.notes.staging://billing/checkout/success', production)).to.equal(false);
      expect(isApprovedReturnDestination('https://staging.notes.example.invalid/account', staging)).to.equal(true);
      expect(isApprovedReturnDestination('https://cloud.notes.example.invalid/account', staging)).to.equal(false);
    });
    const schemes = managed?.schemes ?? { production: 'org.example.notes', staging: 'org.example.notes.staging' };
    for (const [current, other] of [[schemes.production, schemes.staging], [schemes.staging, schemes.production]] as const) {
      // Map only the protocol. Keep hostile paths, encoding and query bytes verbatim.
      const substitute = (value: string) => value.replace(/^org\.example\.notes(\.staging)?:/,
        (_match, preview: string | undefined) => (preview ? other : current) + ':');
      const destinations = fixture.destinations.map(substitute);
      describe(current, () => {
        for (const item of fixture.cases) {
          const url = substitute(item.url);
          it(url, () => expect(isApprovedReturnDestination(url, destinations)).to.equal(item.allowed));
        }
      });
    }
    it('fails closed without configured destinations', () => expect(isApprovedReturnDestination(fixture.destinations[0]!, [])).to.equal(false));
  });
});
