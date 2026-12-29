import { expect } from 'chai';
import sinon from 'sinon';
import { ProviderMappingService } from '../../../../../src/modules/provider-mappings/application/ProviderMappingService.js';

const admin = { subject: 'admin-1', email: null, roles: [] };

describe('ProviderMappingService', () => {
  describe('list', () => {
    it('delegates to the provider mapping repository', async () => {
      const mappings = { list: sinon.stub().resolves([{ provider: 'stripe' }]) };
      const service = new ProviderMappingService(mappings as any, {} as any);

      const result = await service.list();

      expect(result).to.deep.equal([{ provider: 'stripe' }]);
      expect(mappings.list.calledOnce).to.equal(true);
    });
  });

  describe('create', () => {
    it('creates a mapping and records audit metadata', async () => {
      const mapping = { id: '1', productCode: 'example_notes', planCode: 'pro_monthly', provider: 'stripe' };
      const mappings = { create: sinon.stub().resolves(mapping) };
      const auditLogs = { record: sinon.stub().resolves(undefined) };
      const service = new ProviderMappingService(mappings as any, auditLogs as any);

      const result = await service.create({ productCode: 'example_notes', planCode: 'pro_monthly', provider: 'stripe' } as any, { admin });

      expect(result).to.equal(mapping);
      expect(auditLogs.record.calledOnceWith(sinon.match({
        action: 'provider_mapping.create',
        resourceId: '1',
        after: mapping
      }))).to.equal(true);
    });
  });

  describe('update', () => {
    it('loads before state, updates the mapping, and records audit metadata', async () => {
      const before = { id: '1', providerPriceId: 'price_old' };
      const after = { id: '1', providerPriceId: 'price_new' };
      const mappings = {
        findById: sinon.stub().resolves(before),
        update: sinon.stub().resolves(after)
      };
      const auditLogs = { record: sinon.stub().resolves(undefined) };
      const service = new ProviderMappingService(mappings as any, auditLogs as any);

      const result = await service.update('1', { providerPriceId: 'price_new' } as any, { admin });

      expect(result).to.equal(after);
      expect(auditLogs.record.calledOnceWith(sinon.match({
        action: 'provider_mapping.update',
        before,
        after
      }))).to.equal(true);
    });
  });
});
