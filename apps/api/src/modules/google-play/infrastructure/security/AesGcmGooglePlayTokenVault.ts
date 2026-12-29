import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { ConfigService } from '@gaia-framework/config';
import { injectable, unmanaged } from 'inversify';
import { configService } from '../../../../config.js';
import type { EncryptedGooglePlayToken, GooglePlayTokenVault } from '../../domain/GooglePlayTokenVault.js';

const ALGORITHM = 'aes-256-gcm';
const AAD = Buffer.from('billing:google-play:purchase-token:v1', 'utf8');

@injectable()
export class AesGcmGooglePlayTokenVault implements GooglePlayTokenVault {
  constructor(@unmanaged() private readonly config: ConfigService = configService) {}

  encrypt(purchaseToken: string): EncryptedGooglePlayToken {
    const keyVersion = this.config.getNumber('googlePlay.encryption.activeKeyVersion');
    const key = this.keyForVersion(keyVersion);
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    cipher.setAAD(AAD);
    const ciphertext = Buffer.concat([cipher.update(purchaseToken, 'utf8'), cipher.final()]);
    return {
      ciphertext: ciphertext.toString('base64'),
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
      keyVersion
    };
  }

  decrypt(token: EncryptedGooglePlayToken): string {
    const decipher = createDecipheriv(ALGORITHM, this.keyForVersion(token.keyVersion), Buffer.from(token.iv, 'base64'));
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(token.authTag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(token.ciphertext, 'base64')),
      decipher.final()
    ]).toString('utf8');
  }

  private keyForVersion(version: number): Buffer {
    const activeVersion = this.config.getNumber('googlePlay.encryption.activeKeyVersion');
    const encoded = version === activeVersion
      ? this.config.getOptionalString('googlePlay.encryption.activeKeyBase64')
      : this.legacyKeys()[String(version)];
    if (!encoded) {
      throw new Error(`Google Play purchase-token encryption key version ${version} is not configured.`);
    }
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== 32) {
      throw new Error(`Google Play purchase-token encryption key version ${version} must decode to exactly 32 bytes.`);
    }
    return key;
  }

  private legacyKeys(): Record<string, string> {
    const value = this.config.getOptional<Record<string, string>>('googlePlay.encryption.legacyKeys');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }
}
