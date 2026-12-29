import { z } from 'zod';

// One deployment binds a single app identity for each native store. Store
// credentials and serving flags are configured separately from these pins.
export const storePolicySchema = z.strictObject({
  environment: z.enum(['staging', 'production']),
  googlePlay: z.strictObject({
    packageName: z.string().regex(/^[A-Za-z]\w*(?:\.[A-Za-z]\w*)+$/),
    projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
    pubSubAudience: z.string().refine(isRtdnEndpoint, 'Use an exact HTTPS /google-play/rtdn audience.'),
    pubSubServiceAccountEmail: z.string().email()
  }).optional(),
  apple: z.strictObject({
    bundleId: z.string().regex(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/),
    issuerId: z.string().trim().min(1),
    appAppleId: z.number().int().positive().optional(),
    verificationMode: z.enum(['sandbox', 'production', 'dual'])
  }).optional()
}).superRefine(({ environment, googlePlay, apple }, context) => {
  if (googlePlay && !googlePlay.pubSubServiceAccountEmail.endsWith('@' + googlePlay.projectId + '.iam.gserviceaccount.com')) {
    context.addIssue({ code: 'custom', path: ['googlePlay', 'pubSubServiceAccountEmail'],
      message: 'The push identity must belong to the selected Play project.' });
  }
  if (apple && (environment === 'staging') !== (apple.verificationMode === 'sandbox')) {
    context.addIssue({ code: 'custom', path: ['apple', 'verificationMode'],
      message: 'Use sandbox on staging and production or dual verification on production.' });
  }
  if (apple && environment === 'production' && !apple.appAppleId) {
    context.addIssue({ code: 'custom', path: ['apple', 'appAppleId'],
      message: 'Pin the numeric App Store ID for production and dual verification.' });
  }
});

function isRtdnEndpoint(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && value === parsed.origin + '/google-play/rtdn';
  } catch { return false; }
}

type StorePolicy = z.infer<typeof storePolicySchema>;
type LiveSettings = {
  storePolicy?: StorePolicy | undefined;
  googlePlay: {
    enabled: boolean;
    authorityValidation: { enabled: boolean };
    environment?: string | undefined;
    packageName: string;
    projectId: string;
    pubSubAudience: string;
    pubSubServiceAccountEmail: string;
    publisherBaseUrl: string;
    reconciliation: { enabled: boolean };
  };
  apple: {
    enabled: boolean;
    bundleId: string;
    issuerId?: string | undefined;
    keyId?: string | undefined;
    appAppleId?: number | undefined;
    recoveryEnvironment: string;
    verificationMode: string;
    privateKey?: string | undefined;
    privateKeyBase64?: string | undefined;
    privateKeyPath?: string | undefined;
    rootCertificatePaths: string[];
  };
};

export function checkStorePolicy({ storePolicy, googlePlay, apple }: LiveSettings, context: z.RefinementCtx): void {
  function reject(path: string[], message = 'Setting does not match the reviewed store policy.') {
    context.addIssue({ code: 'custom', path, message });
  }

  if (googlePlay.enabled || googlePlay.authorityValidation.enabled) {
    const approved = storePolicy?.googlePlay;
    if (!approved) {
      reject(['storePolicy', 'googlePlay'], 'Pin the Google Play identity before enabling Play or validating authority.');
    } else {
      if (googlePlay.environment !== storePolicy?.environment) reject(['googlePlay', 'environment']);
      for (const field of ['packageName', 'projectId', 'pubSubAudience', 'pubSubServiceAccountEmail'] as const) {
        if (approved[field] !== googlePlay[field]) reject(['googlePlay', field]);
      }
    }
    if (googlePlay.publisherBaseUrl !== 'https://androidpublisher.googleapis.com') {
      reject(['googlePlay', 'publisherBaseUrl'], 'Use the Android Publisher endpoint.');
    }
  }
  if (!googlePlay.enabled && googlePlay.reconciliation.enabled) {
    reject(['googlePlay', 'reconciliation', 'enabled'], 'Play reconciliation requires Google Play.');
  }

  if (!apple.enabled) {
    if (apple.recoveryEnvironment !== 'disabled') {
      reject(['apple', 'recoveryEnvironment'], 'Apple recovery requires Apple verification.');
    }
    return;
  }
  const approved = storePolicy?.apple;
  if (!approved) {
    reject(['storePolicy', 'apple'], 'Pin the App Store identity before enabling Apple verification.');
  } else {
    for (const field of ['bundleId', 'issuerId', 'appAppleId', 'verificationMode'] as const) {
      if (apple[field] !== approved[field]) reject(['apple', field]);
    }
  }
  if (!apple.keyId?.trim() || [apple.privateKey, apple.privateKeyBase64, apple.privateKeyPath].filter(key => key?.trim()).length !== 1) {
    reject(['apple', 'keyId'], 'Supply a signing key ID and exactly one signing key source.');
  }
  if (!apple.rootCertificatePaths.length || apple.rootCertificatePaths.some(path => !path.trim())) {
    reject(['apple', 'rootCertificatePaths'], 'Configure the App Store trust roots.');
  }
  if (apple.recoveryEnvironment !== 'disabled' && apple.verificationMode !== 'dual' &&
    apple.recoveryEnvironment !== apple.verificationMode) {
    reject(['apple', 'recoveryEnvironment'], 'Recovery must be within the selected verification environment.');
  }
}
