import type { ConfigService } from '@gaia-framework/config';
import type { GooglePlayPublisher } from '../../domain/GooglePlayPublisher.js';
import { DisabledGooglePlayPublisher } from './DisabledGooglePlayPublisher.js';
import { GooglePlayPublisherClient } from './GooglePlayPublisherClient.js';

type EnabledPublisherFactory = () => GooglePlayPublisher;

export function createConfiguredGooglePlayPublisher(
  config: ConfigService,
  enabledPublisherFactory: EnabledPublisherFactory = () => new GooglePlayPublisherClient(config)
): GooglePlayPublisher {
  if (!config.getBoolean('googlePlay.enabled')) {
    return new DisabledGooglePlayPublisher();
  }

  // Constructing the real adapter validates its authentication boundary. This is
  // deliberately fail-fast only when Google Play is enabled.
  return enabledPublisherFactory();
}
