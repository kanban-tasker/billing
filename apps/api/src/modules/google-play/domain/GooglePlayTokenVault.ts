export interface EncryptedGooglePlayToken {
  ciphertext: string;
  iv: string;
  authTag: string;
  keyVersion: number;
}

export interface GooglePlayTokenVault {
  encrypt(purchaseToken: string): EncryptedGooglePlayToken;
  decrypt(token: EncryptedGooglePlayToken): string;
}
