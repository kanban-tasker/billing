import { expect } from 'chai';
import { usageCommitSchema } from '../../../../../../src/modules/usage/infrastructure/http/usage.schema.js';

describe('usageCommitSchema', () => {
  describe('safeParse', () => {
    it('normalizes nullable optional provider metadata', () => {
      const parsed = usageCommitSchema.safeParse({
        reservationId: 'res_123',
        providerRequestId: null,
        model: null
      });

      expect(parsed.success).to.equal(true);
      if (!parsed.success) return;
      expect(parsed.data.providerRequestId).to.equal(undefined);
      expect(parsed.data.model).to.equal(undefined);
    });

    it('keeps provided provider metadata', () => {
      const parsed = usageCommitSchema.safeParse({
        reservationId: 'res_123',
        providerRequestId: 'req_abc',
        model: 'gpt-5.5'
      });

      expect(parsed.success).to.equal(true);
      if (!parsed.success) return;
      expect(parsed.data.providerRequestId).to.equal('req_abc');
      expect(parsed.data.model).to.equal('gpt-5.5');
    });
  });
});
