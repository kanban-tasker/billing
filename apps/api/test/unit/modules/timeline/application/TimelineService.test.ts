import { expect } from 'chai';
import sinon from 'sinon';
import { TimelineService } from '../../../../../src/modules/timeline/application/TimelineService.js';

describe('TimelineService', () => {
  describe('append', () => {
    it('delegates timeline creation to the repository', async () => {
      const input = {
        productCode: 'example_notes',
        externalAccountId: 'user-1',
        eventType: 'purchase.completed',
        title: 'Purchase completed'
      };
      const timeline = {
        append: sinon.stub().resolves({ id: 1, ...input }),
        list: sinon.stub()
      };
      const service = new TimelineService(timeline as any);

      const result = await service.append(input as any);

      expect(result).to.deep.equal({ id: 1, ...input });
      expect(timeline.append.calledOnceWith(input)).to.equal(true);
    });

    it('mirrors timeline events into billing activity when configured', async () => {
      const input = {
        productCode: 'example_notes',
        externalAccountId: 'user-1',
        category: 'purchase',
        eventType: 'purchase.completed',
        provider: 'paypal',
        providerResourceId: 'CAP_123',
        summary: 'Purchase completed'
      };
      const timeline = {
        append: sinon.stub().resolves({ id: 1, eventTime: '2026-05-14T12:00:00.000Z', ...input }),
        list: sinon.stub()
      };
      const activity = { record: sinon.stub().resolves({ id: 2 }) };
      const service = new TimelineService(timeline as any, activity as any);

      await service.append(input as any);

      expect(activity.record.calledOnceWith(sinon.match({
        productCode: 'example_notes',
        externalAccountId: 'user-1',
        provider: 'paypal',
        activityType: 'payment',
        eventType: 'purchase.completed',
        title: 'Purchase completed',
        providerResourceId: 'CAP_123'
      }))).to.equal(true);
    });

    it('mirrors the persisted timeline account id into billing activity', async () => {
      const input = {
        productCode: 'example_notes',
        billingAccountId: 123,
        externalAccountId: 'user-1',
        category: 'payment',
        eventType: 'invoice.payment_succeeded',
        provider: 'stripe',
        providerResourceId: 'in_123',
        summary: 'Invoice payment succeeded'
      };
      const timeline = {
        append: sinon.stub().resolves({ id: 1, eventTime: '2026-05-14T12:00:00.000Z', ...input, billingAccountId: null }),
        list: sinon.stub()
      };
      const activity = { record: sinon.stub().resolves({ id: 2 }) };
      const service = new TimelineService(timeline as any, activity as any);

      await service.append(input as any);

      expect(activity.record.calledOnceWith(sinon.match({
        billingAccountId: null
      }))).to.equal(true);
    });
  });

  describe('list', () => {
    it('delegates filters to the timeline repository', async () => {
      const timeline = {
        append: sinon.stub(),
        list: sinon.stub().resolves([{ eventType: 'purchase.completed' }])
      };
      const service = new TimelineService(timeline as any);

      const result = await service.list({ productCode: 'example_notes', externalAccountId: 'user-1' });

      expect(result).to.deep.equal([{ eventType: 'purchase.completed' }]);
      expect(timeline.list.calledOnceWith({ productCode: 'example_notes', externalAccountId: 'user-1' })).to.equal(true);
    });
  });
});
