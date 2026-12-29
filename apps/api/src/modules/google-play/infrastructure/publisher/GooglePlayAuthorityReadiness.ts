import type { ConfigService } from '@gaia-framework/config';
import { configService } from '../../../../config.js';
import type { LoggerService } from '../../../../logging/LoggerService.js';
import { GooglePlayPublisherError, type GooglePlayPublisher } from '../../domain/GooglePlayPublisher.js';
import { GooglePlayPublisherClient } from './GooglePlayPublisherClient.js';

export type GooglePlayAuthorityStatus = 'not_requested' | 'pending' | 'ready' | 'failed';

export class GooglePlayAuthorityReadiness {
  private current: GooglePlayAuthorityStatus = 'not_requested';

  get status(): GooglePlayAuthorityStatus {
    return this.current;
  }

  set(status: GooglePlayAuthorityStatus): void {
    this.current = status;
  }
}

export const googlePlayAuthorityReadiness = new GooglePlayAuthorityReadiness();

export async function validateGooglePlayAuthority(options: {
  logger: LoggerService;
  config?: ConfigService;
  readiness?: GooglePlayAuthorityReadiness;
  publisherFactory?: () => GooglePlayPublisher;
  now?: () => Date;
}): Promise<void> {
  const config = options.config ?? configService;
  const readiness = options.readiness ?? googlePlayAuthorityReadiness;
  if (!config.getBoolean('googlePlay.authorityValidation.enabled')) {
    readiness.set('not_requested');
    return;
  }

  readiness.set('pending');
  try {
    const publisher = options.publisherFactory?.() ?? new GooglePlayPublisherClient(config);
    const now = options.now?.() ?? new Date();
    await publisher.listVoidedPurchases({
      packageName: config.getString('googlePlay.packageName'),
      startTime: new Date(now.getTime() - 1_000)
    });
    readiness.set('ready');
    options.logger.info('Google Play Publisher authority validation succeeded.');
  } catch (error) {
    readiness.set('failed');
    options.logger.error('Google Play Publisher authority validation failed.', {
      reasonCode: error instanceof GooglePlayPublisherError ? error.code : 'authority_probe_failed'
    });
  }
}
