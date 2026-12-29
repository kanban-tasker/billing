import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { ProviderEventRepository } from '../domain/ProviderEventRepository.js';
import type { ProviderEventRecoveryHandlers } from '../domain/ProviderEventRecoveryHandlers.js';
import { serviceUnavailable } from '../../../http/errors.js';

@injectable()
export class ProviderEventRecoveryService {
  constructor(
    @inject(TYPES.ProviderEventRepository) private readonly events: ProviderEventRepository,
    @inject(TYPES.ProviderEventRecoveryHandlers) private readonly handlers: ProviderEventRecoveryHandlers
  ) {}
  async sweep(): Promise<void> { await this.events.recoverDue(this.handlers.enabledProviders(), 100); }
  async process(id: number): Promise<void> {
    const event = await this.events.findById(id);
    if (!event || event.processing_status === 'processed') return;
    const provider = String(event.provider);
    if (!this.handlers.enabledProviders().includes(provider)) serviceUnavailable('Provider processing is disabled.', 'provider_event_busy');
    await this.handlers.process(provider, id);
  }
}
