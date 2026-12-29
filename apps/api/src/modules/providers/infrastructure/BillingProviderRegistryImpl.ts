import { serviceUnavailable } from '../../../http/errors.js';
import { injectable, unmanaged } from 'inversify';
import type { BillingProviderAdapter } from '@billing/core';
import type { ConfigService } from '@gaia-framework/config';
import { configService } from '../../../config.js';
import { PayPalProviderAdapter } from './paypal/PayPalProviderAdapter.js';
import { StripeProviderAdapter } from './stripe/StripeProviderAdapter.js';
import { AppleProviderAdapter } from './apple/AppleProviderAdapter.js';
import { GooglePlayProviderAdapter } from './google-play/GooglePlayProviderAdapter.js';
import type { BillingProviderRegistry } from '../domain/BillingProviderRegistry.js';

export type ProviderAdapterFactory = () => BillingProviderAdapter;

@injectable()
export class BillingProviderRegistryImpl implements BillingProviderRegistry {
  private stripeAdapter: BillingProviderAdapter | undefined;
  private paypalAdapter: BillingProviderAdapter | undefined;
  private appleAdapter: BillingProviderAdapter | undefined;
  private googlePlayAdapter: BillingProviderAdapter | undefined;

  constructor(
    @unmanaged() private readonly config: ConfigService = configService,
    @unmanaged() private readonly stripeFactory: ProviderAdapterFactory = () => new StripeProviderAdapter(),
    @unmanaged() private readonly paypalFactory: ProviderAdapterFactory = () => new PayPalProviderAdapter(),
    @unmanaged() private readonly appleFactory: ProviderAdapterFactory = () => new AppleProviderAdapter(),
    @unmanaged() private readonly googlePlayFactory: ProviderAdapterFactory = () => new GooglePlayProviderAdapter()
  ) {}

  isEnabled(provider: string): boolean {
    const key = provider === 'google_play' ? 'googlePlay' : provider;
    return ['stripe', 'paypal', 'apple', 'googlePlay'].includes(key) && this.config.getBoolean(key + '.enabled');
  }

  getProvider(provider: string): BillingProviderAdapter {
    if (provider === 'stripe') {
      if (!this.config.getBoolean('stripe.enabled')) {
        serviceUnavailable('Stripe provider is disabled.', 'billing_provider_disabled');
      }
      this.stripeAdapter ??= this.stripeFactory();
      return this.stripeAdapter;
    }

    if (provider === 'paypal') {
      if (!this.config.getBoolean('paypal.enabled')) {
        serviceUnavailable('PayPal provider is disabled.', 'billing_provider_disabled');
      }
      this.paypalAdapter ??= this.paypalFactory();
      return this.paypalAdapter;
    }

    if (provider === 'apple') {
      if (!this.config.getBoolean('apple.enabled')) {
        serviceUnavailable('Apple provider is disabled.', 'billing_provider_disabled');
      }
      this.appleAdapter ??= this.appleFactory();
      return this.appleAdapter;
    }

    if (provider === 'google_play') {
      if (!this.config.getBoolean('googlePlay.enabled')) {
        serviceUnavailable('Google Play provider is disabled.', 'billing_provider_disabled');
      }
      this.googlePlayAdapter ??= this.googlePlayFactory();
      return this.googlePlayAdapter;
    }

    throw new Error(`Unsupported billing provider: ${provider}`);
  }
}
