import { HttpError } from '../../../src/http/errors.js';
import sinon from 'sinon';
import { ProviderEventProcessor } from '../../../src/modules/webhooks/application/ProviderEventProcessor.js';
import { ProviderEventExecutionContextImpl } from '../../../src/modules/webhooks/infrastructure/ProviderEventExecutionContextImpl.js';
import type { ProviderEventRepository } from '../../../src/modules/webhooks/domain/ProviderEventRepository.js';
import type { ProviderEventClaim, ProviderEventOutcome } from '../../../src/modules/webhooks/domain/ProviderEventClaim.js';

/** Provider-mapping fixtures expose their existing outcome spies; persistence is tested separately. */
export function eventProcessorFixture(events: Record<string, sinon.SinonStub>): ProviderEventProcessor {
  const repository = {
    ...events,
    claim: sinon.stub().callsFake(async (id: number, triggeredBy: string) => {
      await events.markProcessing?.(id);
      const row = await events.findById?.(id) as Record<string, unknown>;
      return { id, row, triggeredBy, attempt: 1, cycle: 0, lease: { token: 'fixture', owner: 'fixture', expiresAt: new Date(Date.now() + 120_000) } };
    }),
    renew: sinon.stub().resolves(true),
    finish: sinon.stub().callsFake(async (claim: ProviderEventClaim, status: ProviderEventOutcome, metadata?: unknown, error?: unknown) => {
      const spy = status === 'processed' ? events.markProcessed : status === 'deferred' ? events.markDeferred : events.markFailed;
      await spy?.(claim.id, ...(error === undefined ? [] : [error]));
      await events.recordAttempt?.({ providerEventRowId: claim.id, triggeredBy: claim.triggeredBy, status, metadata,
        ...(error === undefined ? {} : { errorMessage: error instanceof HttpError && error.code ? error.code : error instanceof Error ? error.message : String(error) }) });
      return true;
    })
  } as unknown as ProviderEventRepository;
  return new ProviderEventProcessor(repository, { durationMs: 120_000, renewalMs: 30_000 }, new ProviderEventExecutionContextImpl());
}
