import { expect } from 'chai';
import { CheckoutStatementLabel } from '../../../../../src/modules/checkout/domain/CheckoutStatementLabel.js';

describe('CheckoutStatementLabel', () => {
  describe('fromMetadata', () => {
    for (const metadata of [null, undefined, [], 'NOTESDEMO1', {}, { paymentStatementLabel: 123 },
      { paymentStatementLabel: 'NOTES1 TASKER' }, { paymentStatementLabel: 'BAD*LABEL' },
      { paymentStatementLabel: '123' }, { paymentStatementLabel: ' NOTES1' }]) {
      it(`omits unusable optional metadata ${JSON.stringify(metadata)}`, () => {
        expect(CheckoutStatementLabel.fromMetadata(metadata)).to.equal(undefined);
      });
    }

    it('accepts a label that fits even with a ten-character merchant prefix', () => {
      const label = CheckoutStatementLabel.fromMetadata({ paymentStatementLabel: 'NOTESDEMO1', other: true });
      expect(label).to.equal('NOTESDEMO1');
      expect(`EXAMPLE CO* ${label}`).to.have.length(22);
    });
  });
});
