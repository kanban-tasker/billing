import type { ConfigService } from '@gaia-framework/config';

export type HostingMode = 'active' | 'passive';

export function getHostingMode(config: ConfigService): HostingMode {
  const mode = config.getOptionalString('hosting.mode') ?? 'active';
  if (mode !== 'active' && mode !== 'passive') {
    throw new Error('HOSTING_MODE must be configured as active or passive.');
  }

  return mode;
}

export function isActiveHostingMode(config: ConfigService): boolean {
  return getHostingMode(config) === 'active';
}

export function shouldRunStartupMigrations(config: ConfigService): boolean {
  return isActiveHostingMode(config) && config.getOptionalString('runtime.migrations') !== 'explicit';
}
