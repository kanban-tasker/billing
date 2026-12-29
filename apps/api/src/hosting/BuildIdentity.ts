import { readFileSync } from 'node:fs';

/** Image-owned metadata, never a deployment environment setting or access authority. */
export class BuildIdentity {
  public readonly releaseId: string | null;

  public constructor(metadataUrl = new URL('./release.json', import.meta.url)) {
    try {
      const metadata: unknown = JSON.parse(readFileSync(metadataUrl, 'utf8'));
      const value = metadata && typeof metadata === 'object' && 'releaseId' in metadata
        ? metadata.releaseId : null;
      this.releaseId = typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) ? value : null;
    } catch {
      // Local source runs have no image metadata. Missing metadata must fail the
      // deployment identity check, not disable otherwise healthy local behavior.
      this.releaseId = null;
    }
  }
}

export const buildIdentity = new BuildIdentity();
