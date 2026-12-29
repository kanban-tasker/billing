import type { Express } from 'express';
import proxyaddr from 'proxy-addr';

const trustedAppServiceProxy = proxyaddr.compile([
  'loopback',
  'linklocal',
  'uniquelocal'
]);

export function configureTrustedProxy(
  app: Express,
  nodeEnvironment: string,
  configuredHops: number
): void {
  const trustedHops = nodeEnvironment === 'production' ? 1 : configuredHops;
  if (!Number.isInteger(trustedHops) || trustedHops < 0 || trustedHops > 1) {
    throw new Error('http.trustProxyHops must be either 0 or 1.');
  }

  if (trustedHops === 1) {
    app.set(
      'trust proxy',
      (address: string, hop: number) => hop === 0 && trustedAppServiceProxy(address, hop)
    );
    return;
  }

  app.disable('trust proxy');
}
