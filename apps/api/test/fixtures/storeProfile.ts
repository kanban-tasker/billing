import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

// Test-only identities. Do not infer the expected policy from the implementation
// under test. A private assembly supplies its non-secret fixture by absolute path.
const playIdentity = z.strictObject({
  packageName: z.string().min(1),
  projectId: z.string().min(1),
  pubSubAudience: z.url(),
  pubSubServiceAccountEmail: z.email()
});
const profile = z.strictObject({
  apple: z.strictObject({ bundleId: z.string().min(1), appAppleId: z.number().int().positive() }),
  play: z.strictObject({ staging: playIdentity, production: playIdentity }),
  schemes: z.strictObject({ staging: z.string().min(1), production: z.string().min(1) }),
  stagingSite: z.string().min(1),
  localAudience: z.url()
});
const path = process.env.BILLING_TEST_STORE_PROFILE;
if (path !== undefined && !isAbsolute(path)) throw new Error('Supply an absolute store fixture path.');
export const managed = path === undefined ? undefined : profile.parse(JSON.parse(readFileSync(path, 'utf8')));

export const play = managed?.play ?? {
  staging: {
    packageName: 'org.example.fieldnotes.preview',
    projectId: 'fieldnotes-stage',
    pubSubAudience: 'https://preview.example.test/google-play/rtdn',
    pubSubServiceAccountEmail: 'receiver@fieldnotes-stage.iam.gserviceaccount.com'
  },
  production: {
    packageName: 'org.example.fieldnotes',
    projectId: 'fieldnotes-main',
    pubSubAudience: 'https://payments.example.test/google-play/rtdn',
    pubSubServiceAccountEmail: 'receiver@fieldnotes-main.iam.gserviceaccount.com'
  }
};

export function playPolicy(environment: keyof typeof play) {
  return managed ? { appEnvironment: environment } : { storePolicy: { environment, googlePlay: play[environment] } };
}
