import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { CheckoutFinalizationCheckpoint } from '../../checkout/domain/CheckoutFinalizationCheckpoint.js';
import type { JobProcessingCheckpoint } from '../../jobs/domain/JobProcessingCheckpoint.js';
import type { ClaimedBillingJob } from '../../jobs/domain/JobQueue.js';
import type { ProviderEventCheckpoint } from '../../webhooks/domain/ProviderEventCheckpoint.js';
import type { ProviderEventClaim } from '../../webhooks/domain/ProviderEventClaim.js';
import { HttpError } from '../../../http/errors.js';
import type { LoggerService } from '../../../logging/LoggerService.js';
import type { StagingFaultRule } from './StagingFaultConfiguration.js';
import type { DurableFaultConsumption } from './DurableFaultConsumption.js';

export class StagingAcceptanceFaults implements CheckoutFinalizationCheckpoint, JobProcessingCheckpoint, ProviderEventCheckpoint {
  constructor(private readonly rule: StagingFaultRule, private readonly consumption: DurableFaultConsumption,
    private readonly logger: LoggerService, private readonly now: () => number = Date.now,
    private readonly wait: (milliseconds: number, signal: AbortSignal) => Promise<void> =
      async (milliseconds, signal) => { await setTimeout(milliseconds, undefined, { signal }); }) {}

  async prepare(): Promise<void> { await this.consumption.prepare(); }

  async beforeFinalize(input: Parameters<CheckoutFinalizationCheckpoint['beforeFinalize']>[0]): Promise<void> {
    const rule = this.rule;
    if (!this.active() || rule.kind !== 'checkout-rate-limit') return;
    if (input.productCode !== rule.productCode || input.accountId !== rule.accountId
      || input.checkoutId !== rule.checkoutId || input.provider !== rule.provider || !input.providerSessionId.startsWith('cs_test_')
      || createHash('sha256').update(input.providerSessionId).digest('hex') !== rule.sessionHash) return;
    if (!await this.consumption.tryConsume(rule.ruleId, 'throttle')) return;
    if (!this.active()) return;
    this.record('throttle-consumed');
    throw new HttpError(429, 'Too Many Requests', 'Please wait before checking payment status again.',
      'billing_rate_limited', rule.retryAfterSeconds);
  }

  async beforeProviderEvent(claim: ProviderEventClaim): Promise<void> {
    const rule = this.rule;
    if (!this.active() || rule.kind !== 'provider-recovery-pause'
      || claim.id !== rule.providerEventId || claim.row.provider !== rule.provider
      || claim.triggeredBy !== 'admin') return;
    // Exercise ordinary durable failure/recovery; do not fabricate a job or financial result.
    if (!await this.consumption.tryConsume(rule.ruleId, 'defer')) return;
    if (!this.active()) return;
    this.record('event-deferred');
    throw new HttpError(503, 'Service Unavailable', 'Controlled Staging recovery checkpoint.', 'acceptance_recovery_checkpoint');
  }

  async beforeJob(job: ClaimedBillingJob, signal: AbortSignal): Promise<void> {
    const rule = this.rule;
    if (!this.active() || rule.kind !== 'provider-recovery-pause'
      || job.jobType !== 'provider-events.recover' || !matchesEvent(job.payload, rule.providerEventId)) return;
    signal.throwIfAborted();
    if (!await this.consumption.wasConsumed(rule.ruleId, 'defer')
      || !await this.consumption.tryConsume(rule.ruleId, 'pause')) return;
    signal.throwIfAborted();
    if (!this.active()) return;
    this.record('job-pause-reached', job.id);
    const delay = Math.min(rule.pauseSeconds * 1000, Math.max(0, Date.parse(rule.expiresAt) - this.now()));
    try { await this.wait(delay, signal); }
    catch (error) { signal.throwIfAborted(); throw error; }
    signal.throwIfAborted();
    this.record('job-pause-released', job.id);
  }

  private active(): boolean { return this.now() < Date.parse(this.rule.expiresAt); }
  private record(outcome: string, jobId?: number): void {
    this.logger.info('Controlled Staging acceptance checkpoint.', {
      operation: 'staging-acceptance', eventId: this.rule.ruleId, outcome, ...(jobId ? { jobId } : {})
    });
  }
}
function matchesEvent(payload: unknown, expected: number): boolean {
  return typeof payload === 'object' && payload !== null && 'providerEventRowId' in payload
    && payload.providerEventRowId === expected;
}
