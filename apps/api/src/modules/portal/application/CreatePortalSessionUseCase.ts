import { isApprovedReturnDestination, type ReturnDestinations } from '../../checkout/domain/ReturnDestinationPolicy.js';
import type { BillingProvider, PortalSessionRequest } from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { badRequest, notFound } from '../../../http/errors.js';
import type { MetricsService } from '../../../metrics/MetricsService.js';
import type { BillingAccountRepository } from '../../accounts/domain/BillingAccountRepository.js';
import type { InternalBillingRepository } from '../../internal/domain/InternalBillingRepository.js';
import type { BillingProviderRegistry } from '../../providers/domain/BillingProviderRegistry.js';
import type { SubscriptionRepository } from '../../subscriptions/domain/SubscriptionRepository.js';

@injectable()
export class CreatePortalSessionUseCase {
  constructor(
    @inject(TYPES.AccountRepository) private readonly accounts: BillingAccountRepository,
    @inject(TYPES.InternalBillingRepository) private readonly internal: InternalBillingRepository,
    @inject(TYPES.SubscriptionRepository) private readonly subscriptions: SubscriptionRepository,
    @inject(TYPES.BillingProviderRegistry) private readonly providers: BillingProviderRegistry,
    @inject(TYPES.MetricsService) private readonly metrics: MetricsService,
    @inject(TYPES.ReturnDestinations) private readonly returnDestinations: ReturnDestinations
  ) {}

  async execute(productCode: string, input: PortalSessionRequest) {
    const destinations = this.returnDestinations[productCode] ?? [];
    if (!isApprovedReturnDestination(input.returnUrl, destinations)) {
      badRequest('Return destination is not approved for this product.', 'billing_return_url_invalid');
    }
    const account = await this.accounts.findRow(productCode, input.accountId);
    if (!account) notFound('Billing account not found.');

    const activeBilling = await this.subscriptions.findActiveForAccount(productCode, input.accountId);
    const activeProvider = typeof activeBilling?.provider === 'string'
      ? activeBilling.provider as BillingProvider
      : undefined;
    const providerCode = input.provider ?? activeProvider ?? 'stripe';
    rejectNativePortal(providerCode);
    const customer = await this.internal.findProviderCustomerId(Number(account.id), providerCode);
    if (!customer) notFound('Billing customer not found.');

    const provider = this.providers.getProvider(providerCode);
    const session = await provider.createPortalSession({ providerCustomerId: customer, returnUrl: input.returnUrl });
    this.metrics.recordPortalCreated({ productCode, provider: providerCode });
    return session;
  }
}

function rejectNativePortal(provider: BillingProvider): void {
  if (provider === 'apple') {
    badRequest('Apple App Store subscriptions are externally managed. Open Apple subscription settings to manage this subscription.');
  }
  if (provider === 'google_play') {
    badRequest('Google Play subscriptions are externally managed. Open Google Play subscription settings to manage this subscription.');
  }
}
