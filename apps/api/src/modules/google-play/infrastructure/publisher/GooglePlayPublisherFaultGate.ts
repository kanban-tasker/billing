import { existsSync } from 'node:fs';
import type { ConfigService } from '@gaia-framework/config';
import { injectable, unmanaged } from 'inversify';
import { configService } from '../../../../config.js';
import { GooglePlayPublisherError } from '../../domain/GooglePlayPublisher.js';

type MarkerExists = (path: string) => boolean;

@injectable()
export class GooglePlayPublisherFaultGate {
  constructor(
    @unmanaged() private readonly config: ConfigService = configService,
    @unmanaged() private readonly markerExists: MarkerExists = existsSync
  ) {}

  assertAvailable(): void {
    const markerPath = this.config.getString('googlePlay.testFaults.publisherUnavailableMarkerPath');
    if (!markerPath || !this.markerExists(markerPath)) return;
    throw new GooglePlayPublisherError(
      'Google Play Publisher is temporarily unavailable for a controlled play-local test.',
      'publisher_test_outage',
      true,
      1000
    );
  }
}
