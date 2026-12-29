import { expect } from 'chai';
import { AesGcmGooglePlayTokenVault } from '../../../../../../src/modules/google-play/infrastructure/security/AesGcmGooglePlayTokenVault.js';

describe('AesGcmGooglePlayTokenVault', () => {
  describe('encrypt', () => {
    it('encrypts purchase tokens without retaining plaintext and supports key rotation', () => {
      const firstKey = Buffer.alloc(32, 1).toString('base64');
      const secondKey = Buffer.alloc(32, 2).toString('base64');
      const firstVault = new AesGcmGooglePlayTokenVault(config(1, firstKey));
      const encrypted = firstVault.encrypt('secret-reusable-purchase-token');

      expect(JSON.stringify(encrypted)).not.to.contain('secret-reusable-purchase-token');
      expect(firstVault.decrypt(encrypted)).to.equal('secret-reusable-purchase-token');

      const rotatedVault = new AesGcmGooglePlayTokenVault(config(2, secondKey, { 1: firstKey }));
      expect(rotatedVault.decrypt(encrypted)).to.equal('secret-reusable-purchase-token');
      expect(rotatedVault.encrypt('new-token').keyVersion).to.equal(2);
    });
  });
});

function config(activeVersion: number, activeKey: string, legacyKeys: Record<string, string> = {}) {
  return {
    getNumber: (key: string) => key.endsWith('activeKeyVersion') ? activeVersion : 0,
    getOptionalString: (key: string) => key.endsWith('activeKeyBase64') ? activeKey : undefined,
    getOptional: (key: string) => key.endsWith('legacyKeys') ? legacyKeys : undefined
  } as any;
}
