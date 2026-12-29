import { expect } from 'chai';
import assert from 'node:assert/strict';
import sinon from 'sinon';
import { LeaseLostError } from '../../../../../src/modules/jobs/domain/WorkLease.js';
import type { BillingProviderAdapter, ProviderReconciliationSnapshot } from '@billing/core';
import type { ReconciliationRepository } from '../../../../../src/modules/reconciliation/domain/ReconciliationRepository.js';
import { TimelineService } from '../../../../../src/modules/timeline/application/TimelineService.js';
import { ReconciliationService } from '../../../../../src/modules/reconciliation/application/ReconciliationService.js';

describe('ReconciliationService', () => {
  describe('listRuns', () => {
    it('delegates run listing to the repository', async () => {
      const reconciliation = { listRuns: sinon.stub().resolves([{ provider: 'stripe' }]) };
      const service = new ReconciliationService(reconciliation as any, {} as any, {} as any);

      const result = await service.listRuns();

      expect(result).to.deep.equal([{ provider: 'stripe' }]);
      expect(reconciliation.listRuns.calledOnce).to.equal(true);
    });
  });

  describe('listItems', () => {
    it('delegates item listing by run id to the repository', async () => {
      const reconciliation = { listItems: sinon.stub().resolves([{ driftType: 'missing_local_record' }]) };
      const service = new ReconciliationService(reconciliation as any, {} as any, {} as any);

      const result = await service.listItems(7);

      expect(result).to.deep.equal([{ driftType: 'missing_local_record' }]);
      expect(reconciliation.listItems.calledOnceWith(7)).to.equal(true);
    });
  });

  describe('run', () => {
    it('does not report a provider result after a replacement worker has taken the job', async () => {
      for (const providerFailed of [false, true]) {
        const reconciliation = {
          createRun: sinon.stub().resolves({ id: 7 }),
          completeRun: sinon.stub().rejects(new LeaseLostError()),
          failRun: sinon.stub().rejects(new LeaseLostError())
        };
        const getProvider = sinon.stub();
        if (providerFailed) getProvider.throws(new Error('late provider failure'));
        else getProvider.returns({ listReconciliationSnapshots: async () => [] });
        const timeline = sinon.createStubInstance(TimelineService);
        const service = new ReconciliationService(
          reconciliation as unknown as ReconciliationRepository, { getProvider, isEnabled: () => true }, timeline
        );
        await assert.rejects(service.run({ provider: 'stripe' }), LeaseLostError);
        assert.equal(reconciliation.failRun.callCount, providerFailed ? 1 : 0);
        sinon.assert.notCalled(timeline.append);
      }
    });

    for (const loggingThrows of [false, true]) {
      it(`preserves durable failure handling with safe optional logging (throws=${loggingThrows})`, async () => {
        const error = new Error('private customer response must not leave the existing durable path');
        const reconciliation = {
          createRun: sinon.stub().resolves({ id: 7 }),
          failRun: sinon.stub().resolves({ status: 'failed' })
        };
        const providers = { getProvider: sinon.stub().throws(error), isEnabled: () => false };
        const timeline = sinon.createStubInstance(TimelineService);
        const logger = { error: sinon.stub(), info: sinon.stub(), warn: sinon.stub(), debug: sinon.stub() };
        if (loggingThrows) logger.error.throws(new Error('telemetry unavailable'));
        const service = new ReconciliationService(reconciliation as unknown as ReconciliationRepository,
          providers, timeline, logger);

        expect(await service.run({ provider: 'stripe' })).to.deep.equal({ status: 'failed' });
        sinon.assert.calledOnceWithExactly(reconciliation.failRun, 7, error);
        sinon.assert.calledOnceWithExactly(logger.error, 'Billing reconciliation failed.', {
          operation: 'reconciliation', provider: 'stripe', outcome: 'failed',
          errorType: 'Error', errorCode: 'operation_failed'
        });
      });
    }
    it('records drift for provider snapshots with Billing metadata and appends a timeline summary', async () => {
      const run = { id: 1, provider: 'stripe' };
      const completed = { ...run, status: 'completed', checkedCount: 1, driftCount: 1, repairedCount: 0 };
      const reconciliation = {
        createRun: sinon.stub().resolves(run),
        localExists: sinon.stub().resolves(null),
        addItem: sinon.stub().resolves(undefined),
        completeRun: sinon.stub().resolves(completed)
      };
      const provider = {
        listReconciliationSnapshots: sinon.stub().resolves([
          {
            resourceType: 'checkout_session',
            providerResourceId: 'cs_1',
            metadata: { product_code: 'example_notes' }
          },
          {
            resourceType: 'checkout_session',
            providerResourceId: 'cs_unrelated',
            metadata: {}
          }
        ])
      };
      const providers = { getProvider: sinon.stub().returns(provider) };
      const timeline = { append: sinon.stub().resolves({}) };
      const service = new ReconciliationService(reconciliation as any, providers as any, timeline as any);

      const result = await service.run({ provider: 'stripe' as const, repair: false });

      expect(result).to.equal(completed);
      expect(reconciliation.addItem.calledOnceWith(sinon.match({
        runId: 1,
        provider: 'stripe',
        resourceType: 'checkout_session',
        providerResourceId: 'cs_1',
        driftType: 'missing_local_record'
      }))).to.equal(true);
      expect(reconciliation.completeRun.calledOnceWith(1, {
        checkedCount: 1, driftCount: 1, repairedCount: 0,
        metadata: { notIngestedProviderEvents: { count: 0, byEventType: {} } }
      })).to.equal(true);
      expect(timeline.append.calledOnceWith(sinon.match({
        eventType: 'reconciliation.completed',
        severity: 'warning'
      }))).to.equal(true);
    });

    it('reports expected omissions visibly while preserving missing required, unknown and resource records', async () => {
      const snapshots: ProviderReconciliationSnapshot[] = [
        {
          resourceType: 'provider_event', providerResourceId: 'evt_unused', status: 'unused',
          localRecordExpectation: 'not_ingested', metadata: { product_code: 'fixture' }
        },
        {
          resourceType: 'provider_event', providerResourceId: 'evt_unused2', status: 'unused',
          localRecordExpectation: 'not_ingested', metadata: { object_metadata: { product_code: 'fixture' } }
        },
        {
          resourceType: 'provider_event', providerResourceId: 'evt_required', status: 'required',
          localRecordExpectation: 'required', metadata: { product_code: 'fixture' }
        },
        {
          resourceType: 'provider_event', providerResourceId: 'evt_legacy', status: 'new',
          metadata: { product_code: 'fixture' }
        },
        {
          resourceType: 'provider_event', providerResourceId: 'evt_local', status: 'unused',
          localRecordExpectation: 'not_ingested', metadata: {}
        },
        {
          resourceType: 'provider_event', providerResourceId: 'evt_unrelated', status: 'unused',
          localRecordExpectation: 'not_ingested', metadata: {}
        },
        ...(['checkout_session', 'subscription', 'refund', 'dispute'] as const).map(resourceType => ({
          resourceType, providerResourceId: resourceType, status: null, localRecordExpectation: 'not_ingested' as const,
          metadata: { metadata: { product_code: 'fixture' } }
        }))
      ];
      const reconciliation = {
        createRun: sinon.stub().resolves({ id: 1 }),
        localExists: sinon.stub().callsFake(async (_provider, _type, id) => id === 'evt_local' ? '7' : null),
        addItem: sinon.stub().resolves(),
        completeRun: sinon.stub().callsFake(async (_id, summary) => ({ id: 1, ...summary })),
        failRun: sinon.stub().resolves(),
        listRuns: sinon.stub().resolves([]),
        listItems: sinon.stub().resolves([])
      } satisfies ReconciliationRepository;
      const provider = { listReconciliationSnapshots: sinon.stub().resolves(snapshots) } as unknown as BillingProviderAdapter;
      const providers = { isEnabled: () => true, getProvider: () => provider };
      const timeline = sinon.createStubInstance(TimelineService);
      const service = new ReconciliationService(reconciliation, providers, timeline);

      const result = await service.run({ provider: 'stripe', repair: true });

      expect(result).to.include({ checkedCount: 9, driftCount: 6, repairedCount: 0 });
      expect(result.metadata).to.deep.equal({ notIngestedProviderEvents: { count: 2, byEventType: { unused: 2 } } });
      expect(reconciliation.addItem.getCalls().map(call => call.args[0].providerResourceId)).to.deep.equal([
        'evt_required', 'evt_legacy', 'checkout_session', 'subscription', 'refund', 'dispute'
      ]);
      expect(reconciliation.addItem.getCalls().every(call => call.args[0].actionTaken === 'detected')).to.equal(true);
      sinon.assert.calledOnceWithMatch(timeline.append, { severity: 'warning', metadata: result });
      sinon.assert.notCalled(reconciliation.failRun);
    });

    it('fails the run visibly when provider enumeration fails', async () => {
      const error = new Error('provider unavailable');
      const reconciliation = {
        createRun: sinon.stub().resolves({ id: 1 }),
        failRun: sinon.stub().resolves({ status: 'failed' })
      };
      const providers = { getProvider: sinon.stub().throws(error), isEnabled: () => false };
      const timeline = sinon.createStubInstance(TimelineService);
      const service = new ReconciliationService(reconciliation as unknown as ReconciliationRepository, providers, timeline);

      expect(await service.run({ provider: 'stripe' })).to.deep.equal({ status: 'failed' });
      sinon.assert.calledOnceWithExactly(reconciliation.failRun, 1, error);
      sinon.assert.calledOnceWithMatch(timeline.append, { eventType: 'reconciliation.failed', severity: 'error' });
    });
  });
});
