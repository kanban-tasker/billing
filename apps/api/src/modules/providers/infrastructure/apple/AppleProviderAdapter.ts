import { MissingSandboxChain } from '../../../apple/domain/AppleSubscriptionObservation.js';
import { qualifyingRecoveryPeriods } from '../../../apple/domain/AppleRecoveryHistory.js';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  APIError,
  ProductType,
  GetTransactionHistoryVersion,
  APIException,
  AppStoreServerAPIClient,
  Environment,
  SignedDataVerifier,
  type JWSRenewalInfoDecodedPayload,
  type JWSTransactionDecodedPayload
} from '@apple/app-store-server-library';
import type { ProviderEnvironment } from '@billing/types';
import type {
  BillingProviderAdapter,
  CreateCheckoutSessionInput,
  CreateProviderCustomerInput,
  ProviderReconciliationSnapshot,
  VerifiedProviderEvent
} from '@billing/core';
import { configService } from '../../../../config.js';
import { badRequest } from '../../../../http/errors.js';

export interface AppleVerifiedTransaction {
  transaction: JWSTransactionDecodedPayload;
  signedTransactionInfo: string;
  providerEnvironment: Extract<ProviderEnvironment, 'production' | 'sandbox'>;
}

export class AppleProviderAdapter implements BillingProviderAdapter {
  readonly provider = 'apple' as const;
  private readonly apiClients = new Map<AppleEnvironmentName, AppStoreServerAPIClient>();
  private readonly verifiers = new Map<AppleEnvironmentName, SignedDataVerifier>();

  async findOrCreateCustomer(input: CreateProviderCustomerInput): Promise<string> {
    return `apple-account-${input.billingAccountId}`;
  }

  async createCheckoutSession(_input: CreateCheckoutSessionInput): Promise<never> {
    badRequest('Apple In-App Purchase checkout must be started in the iOS app with StoreKit.');
  }

  async createPortalSession(): Promise<never> {
    badRequest('Apple does not provide a Billing-managed customer portal URL.');
  }

  async verifyWebhook(payload: Buffer): Promise<VerifiedProviderEvent> {
    const body = JSON.parse(payload.toString('utf8')) as { signedPayload?: string };
    if (!body.signedPayload) badRequest('Apple webhook signedPayload is required.');
    const providerEnvironment = this.environmentForSignedPayload(body.signedPayload);
    const notification = await this.signedDataVerifier(providerEnvironment).verifyAndDecodeNotification(body.signedPayload);
    requireVerifiedEnvironment(notification.data?.environment, providerEnvironment);
    return {
      provider: this.provider,
      providerEnvironment,
      providerEventId: notification.notificationUUID ?? createHash('sha256').update(body.signedPayload).digest('hex'),
      eventType: notification.notificationType ?? 'UNKNOWN',
      payload: {
        notification,
        providerEnvironment
      }
    };
  }

  async verifySignedTransaction(
    signedTransactionInfo: string,
    expectedEnvironment?: AppleEnvironmentName
  ): Promise<AppleVerifiedTransaction> {
    const providerEnvironment = expectedEnvironment ?? this.environmentForSignedPayload(signedTransactionInfo);
    const transaction = await this.signedDataVerifier(providerEnvironment).verifyAndDecodeTransaction(signedTransactionInfo);
    requireVerifiedEnvironment(transaction.environment, providerEnvironment);
    return { transaction, signedTransactionInfo, providerEnvironment };
  }

  async verifySignedRenewalInfo(
    signedRenewalInfo: string,
    expectedEnvironment?: AppleEnvironmentName
  ): Promise<JWSRenewalInfoDecodedPayload> {
    const providerEnvironment = expectedEnvironment ?? this.environmentForSignedPayload(signedRenewalInfo);
    const renewalInfo = await this.signedDataVerifier(providerEnvironment).verifyAndDecodeRenewalInfo(signedRenewalInfo);
    requireVerifiedEnvironment(renewalInfo.environment, providerEnvironment);
    return renewalInfo;
  }

  async getTransaction(transactionId: string): Promise<AppleVerifiedTransaction> {
    const mode = appleVerificationMode();
    if (mode !== 'dual') return this.getTransactionFromEnvironment(transactionId, mode);

    try {
      return await this.getTransactionFromEnvironment(transactionId, 'production');
    } catch (error) {
      if (!isAppleTransactionNotFound(error)) throw error;
      return this.getTransactionFromEnvironment(transactionId, 'sandbox');
    }
  }

  private async getTransactionFromEnvironment(
    transactionId: string,
    providerEnvironment: AppleEnvironmentName
  ): Promise<AppleVerifiedTransaction> {
    const response = await this.appStoreClient(providerEnvironment).getTransactionInfo(transactionId);
    if (!response.signedTransactionInfo) badRequest('Apple did not return signed transaction information.');
    return this.verifySignedTransaction(response.signedTransactionInfo, providerEnvironment);
  }

  async recoveryPeriods(current: AppleVerifiedTransaction, deletedAt: number | null) {
    const tx = current.transaction;
    if (!tx.purchaseDate || !tx.originalTransactionId || !tx.subscriptionGroupIdentifier) return [];
    const client = this.appStoreClient(current.providerEnvironment);
    let revision: string | null = null;
    const periods = new Map<string, JWSTransactionDecodedPayload>();
    for (let page = 0; page < 10; page++) {
      const history = await client.getTransactionHistory(tx.originalTransactionId, revision, {
        endDate: tx.purchaseDate + 1, subscriptionGroupIdentifiers: [tx.subscriptionGroupIdentifier], productTypes: [ProductType.AUTO_RENEWABLE]
      }, GetTransactionHistoryVersion.V2);
      for (const signed of history.signedTransactions ?? []) {
        const item = (await this.verifySignedTransaction(signed, current.providerEnvironment)).transaction;
        if (item.originalTransactionId !== tx.originalTransactionId) continue;
        if (!item.transactionId || !item.purchaseDate || !item.expiresDate || periods.has(item.transactionId)) return [];
        periods.set(item.transactionId, item);
      }
      if (!history.hasMore) {
        return qualifyingRecoveryPeriods(tx, [...periods.values()], deletedAt);
      }
      if (!history.revision || history.revision === revision) return [];
      revision = history.revision;
    }
    return [];
  }

  async currentSubscription(chainId: string, environment: AppleEnvironmentName) {
    const response = await this.appStoreClient(environment).getAllSubscriptionStatuses(chainId);
    const matches = response.data?.flatMap(group => group.lastTransactions ?? []).filter(item => item.originalTransactionId === chainId);
    if (matches?.length !== 1 || !matches[0]?.signedTransactionInfo || !matches[0].status)
      throw new Error('Apple returned no definitive subscription state.');
    const verified = await this.verifySignedTransaction(matches[0].signedTransactionInfo, environment);
    if (verified.transaction.originalTransactionId !== chainId) throw new Error('Apple subscription chain mismatch.');
    return { status: matches[0].status, verified };
  }

  // Polling requires signed renewal facts too. Keep recovery's transaction-only
  // lookup separate so that a missing renewal JWS cannot change Restore behavior.
  async subscriptionSnapshot(chainId: string, environment: AppleEnvironmentName) {
    const mode = appleVerificationMode();
    if (mode !== 'dual' && mode !== environment) throw new Error('Apple environment is disabled.');
    const response = await this.appStoreClient(environment).getAllSubscriptionStatuses(chainId);
    requireVerifiedEnvironment(response.environment, environment);
    if (!response.bundleId || response.bundleId !== configService.getString('apple.bundleId') ||
        (environment === 'production' && (!response.appAppleId ||
          response.appAppleId !== configService.getOptionalNumber('apple.appAppleId'))))
      throw new Error('Apple returned a different application.');
    const matches = response.data?.flatMap(group => (group.lastTransactions ?? [])
      .filter(item => item.originalTransactionId === chainId)
      .map(item => ({ ...item, group: group.subscriptionGroupIdentifier })));
    if (environment === 'sandbox' && matches?.length === 0 &&
        response.data?.every(group => !!group.subscriptionGroupIdentifier &&
          Array.isArray(group.lastTransactions) && group.lastTransactions.every(t => !!t.originalTransactionId)))
      throw new MissingSandboxChain();
    const item = matches?.[0];
    if (matches?.length !== 1 || !item?.signedTransactionInfo || !item.signedRenewalInfo ||
        !item.group || !item.status || ![1, 2, 3, 4, 5].includes(item.status))
      throw new Error('Apple returned no definitive subscription snapshot.');
    const verified = await this.verifySignedTransaction(item.signedTransactionInfo, environment);
    const renewalInfo = await this.verifySignedRenewalInfo(item.signedRenewalInfo, environment);
    if (verified.transaction.originalTransactionId !== chainId || renewalInfo.originalTransactionId !== chainId ||
        verified.transaction.bundleId !== response.bundleId || verified.transaction.subscriptionGroupIdentifier !== item.group ||
        !verified.transaction.productId || verified.transaction.productId !== renewalInfo.productId)
      throw new Error('Apple returned mismatched subscription evidence.');
    return { status: item.status, verified, renewalInfo };
  }

  async setSubscriptionToken(chainId: string, environment: AppleEnvironmentName, token: string) {
    await this.appStoreClient(environment).setAppAccountToken(chainId, { appAccountToken: token });
  }

  async requestTestNotification(): Promise<unknown> {
    return this.appStoreClient(preferredServerApiEnvironment()).requestTestNotification();
  }

  async getTestNotificationStatus(token: string): Promise<unknown> {
    return this.appStoreClient(preferredServerApiEnvironment()).getTestNotificationStatus(token);
  }

  async listReconciliationSnapshots(): Promise<ProviderReconciliationSnapshot[]> {
    return [];
  }

  private appStoreClient(providerEnvironment: AppleEnvironmentName): AppStoreServerAPIClient {
    const existing = this.apiClients.get(providerEnvironment);
    if (existing) return existing;
    const client = new AppStoreServerAPIClient(
      applePrivateKey(),
      requireConfig('apple.keyId'),
      requireConfig('apple.issuerId'),
      configService.getString('apple.bundleId'),
      toAppleEnvironment(providerEnvironment)
    );
    this.apiClients.set(providerEnvironment, client);
    return client;
  }

  private signedDataVerifier(providerEnvironment: AppleEnvironmentName): SignedDataVerifier {
    const existing = this.verifiers.get(providerEnvironment);
    if (existing) return existing;
    const verifier = new SignedDataVerifier(
      appleRootCertificates(),
      configService.getBoolean('apple.enableOnlineChecks'),
      toAppleEnvironment(providerEnvironment),
      configService.getString('apple.bundleId'),
      configService.getOptionalNumber('apple.appAppleId')
    );
    this.verifiers.set(providerEnvironment, verifier);
    return verifier;
  }

  private environmentForSignedPayload(signedPayload: string): AppleEnvironmentName {
    const environment = unverifiedAppleEnvironment(signedPayload);
    const mode = appleVerificationMode();
    if (mode !== 'dual' && environment !== mode) {
      badRequest('Apple signed data belongs to an environment that is not enabled.');
    }
    return environment;
  }
}

type AppleEnvironmentName = 'production' | 'sandbox';

function appleVerificationMode(): 'sandbox' | 'production' | 'dual' {
  return configService.getString('apple.verificationMode') as 'sandbox' | 'production' | 'dual';
}

function preferredServerApiEnvironment(): AppleEnvironmentName {
  return appleVerificationMode() === 'sandbox' ? 'sandbox' : 'production';
}

function toAppleEnvironment(providerEnvironment: AppleEnvironmentName): Environment {
  return providerEnvironment === 'production' ? Environment.PRODUCTION : Environment.SANDBOX;
}

function unverifiedAppleEnvironment(signedPayload: string): AppleEnvironmentName {
  const parts = signedPayload.split('.');
  if (parts.length !== 3 || !parts[1]) badRequest('Apple signed data is malformed.');
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      environment?: unknown;
      data?: { environment?: unknown };
    };
    return normalizeAppleEnvironment(payload.data?.environment ?? payload.environment);
  } catch {
    badRequest('Apple signed data is malformed.');
  }
}

function normalizeAppleEnvironment(value: unknown): AppleEnvironmentName {
  if (value === Environment.PRODUCTION || String(value).toLowerCase() === 'production') return 'production';
  if (value === Environment.SANDBOX || String(value).toLowerCase() === 'sandbox') return 'sandbox';
  badRequest('Apple signed data contains an unsupported environment.');
}

function requireVerifiedEnvironment(value: unknown, expected: AppleEnvironmentName): void {
  if (normalizeAppleEnvironment(value) !== expected) {
    badRequest('Apple signed data environment does not match its verified environment.');
  }
}

function isAppleTransactionNotFound(error: unknown): boolean {
  return error instanceof APIException && error.apiError === APIError.TRANSACTION_ID_NOT_FOUND;
}

function requireConfig(key: string): string {
  const value = configService.getOptionalString(key);
  if (!value) throw new Error(`${key} is required when Apple IAP is enabled.`);
  return value;
}

function applePrivateKey(): string {
  const direct = configService.getOptionalString('apple.privateKey');
  if (direct) return direct.replace(/\\n/g, '\n');
  const encoded = configService.getOptionalString('apple.privateKeyBase64');
  if (encoded) return Buffer.from(encoded, 'base64').toString('utf8');
  const path = configService.getOptionalString('apple.privateKeyPath');
  if (path) return readFileSync(path, 'utf8');
  throw new Error('apple.privateKey, apple.privateKeyBase64, or apple.privateKeyPath is required when Apple IAP is enabled.');
}

function appleRootCertificates(): Buffer[] {
  const paths = configService.getStringArray('apple.rootCertificatePaths');
  if (paths.length === 0) {
    throw new Error('apple.rootCertificatePaths must include Apple Root CA DER/PEM certificates for signed transaction and notification verification.');
  }
  return paths.map((path) => readFileSync(path));
}
