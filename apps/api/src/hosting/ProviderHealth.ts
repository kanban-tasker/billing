import { configService } from '../config.js';
import { getHostingMode } from './HostingMode.js';
import { buildIdentity } from './BuildIdentity.js';
import { googlePlayAuthorityReadiness } from '../modules/google-play/infrastructure/publisher/GooglePlayAuthorityReadiness.js';

export function providerHealth() {
  const hostingMode = getHostingMode(configService);
  const appleEnabled = configService.getBoolean('apple.enabled');
  const appleRootCertificatesConfigured = configService.getStringArray('apple.rootCertificatePaths').length > 0;
  const googlePlayEnabled = configService.getBoolean('googlePlay.enabled');
  const googlePlayEncryptionConfigured = Boolean(
    configService.getOptionalString('googlePlay.encryption.activeKeyBase64')
  );
  const googlePlayReconciliationConfigured = configService.getBoolean('googlePlay.reconciliation.enabled');
  const googlePlayWorkerConfigured =
    configService.getBoolean('jobs.queue.workerEnabled') ||
    configService.getBoolean('jobs.queue.externalWorkerExpected');
  const effectiveGooglePlayWorkerConfigured = hostingMode === 'passive' || googlePlayWorkerConfigured;
  const googlePlayAuthorityStatus = googlePlayAuthorityReadiness.status;
  const authorityDegraded = googlePlayAuthorityStatus === 'pending' || googlePlayAuthorityStatus === 'failed';
  const degraded =
    authorityDegraded ||
    (appleEnabled && !appleRootCertificatesConfigured) ||
    (googlePlayEnabled &&
      (!googlePlayEncryptionConfigured || !googlePlayReconciliationConfigured || !effectiveGooglePlayWorkerConfigured));
  return {
    status: degraded ? 'degraded' : 'ok',
    releaseId: buildIdentity.releaseId,
    hostingMode,
    apple: {
      enabled: appleEnabled,
      verificationMode: configService.getString('apple.verificationMode'),
      bundleId: configService.getString('apple.bundleId'),
      rootCertificatesConfigured: appleRootCertificatesConfigured
    },
    googlePlay: {
      enabled: googlePlayEnabled,
      packageName: configService.getString('googlePlay.packageName'),
      tokenEncryptionConfigured: googlePlayEncryptionConfigured,
      reconciliationConfigured: googlePlayReconciliationConfigured,
      jobWorkerMode:
        hostingMode === 'passive'
          ? 'passive'
          : configService.getBoolean('jobs.queue.workerEnabled')
            ? 'in_process'
            : googlePlayWorkerConfigured
              ? 'external'
              : 'missing',
      publisherAuthentication: 'application_default_credentials',
      authorityValidation: googlePlayAuthorityStatus
    }
  };
}
