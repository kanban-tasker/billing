import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { ProviderEventRepository } from '../domain/ProviderEventRepository.js';

@injectable()
export class ProviderEventService {
  constructor(@inject(TYPES.ProviderEventRepository) private readonly events: ProviderEventRepository) {}

  listRecent() {
    return this.events.listRecent();
  }

  listAttempts(providerEventRowId: number) {
    return this.events.listAttempts(providerEventRowId);
  }

  findById(providerEventRowId: number) {
    return this.events.findById(providerEventRowId);
  }
}
