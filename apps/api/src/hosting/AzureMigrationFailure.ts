import { AzureMigrationSecret, type AzureMigrationCredentialFailureReason } from './AzureMigrationSecret.js';

export type AzureMigrationStage = 'validate-configuration' | 'read-credential' | 'load-database-configuration' |
  'database-preflight' | 'await-authorization' | 'apply-migrations' | 'close-database';

export type AzureMigrationDatabaseFailureReason = 'acquisition-timeout' | 'dns' | 'connection-refused' |
  'connection-reset' | 'network-timeout' | 'tls';

export interface AzureMigrationFailureMetadata {
  stage: AzureMigrationStage;
  sqlState?: string;
  credentialFailureReason?: AzureMigrationCredentialFailureReason;
  databaseFailureReason?: AzureMigrationDatabaseFailureReason;
}

/** Deployment diagnostics omit raw driver/SDK errors, SQL and credential values. */
export class AzureMigrationFailure {
  static logging(): Record<'error' | 'warn' | 'debug' | 'deprecate', (message: unknown) => void> {
    // Knex otherwise emits raw migration error.message before the sanitized catch.
    const omitPrivateDiagnostic = () => undefined;

    return { error: omitPrivateDiagnostic, warn: omitPrivateDiagnostic,
      debug: omitPrivateDiagnostic, deprecate: omitPrivateDiagnostic };
  }

  static metadata(stage: AzureMigrationStage, error: unknown): AzureMigrationFailureMetadata {
    try {
      // Do not invoke unknown SDK/driver getters while handling a private failure.
      const code = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
      const databaseReason = this.databaseReason(error, code);
      const sqlState = !databaseReason && typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;

      const credentialFailureReason = stage === 'read-credential' ? AzureMigrationSecret.failureReason(error) : undefined;
      const databaseFailureReason = stage === 'database-preflight' || stage === 'apply-migrations'
        ? databaseReason : undefined;

      return { stage, ...(sqlState ? { sqlState } : {}),
        ...(credentialFailureReason ? { credentialFailureReason } : {}),
        ...(databaseFailureReason ? { databaseFailureReason } : {}) };
    } catch {
      return { stage };
    }
  }

  private static databaseReason(error: unknown, code: unknown): AzureMigrationDatabaseFailureReason | undefined {
    switch (code) {
      case 'ENOTFOUND': case 'EAI_AGAIN': return 'dns';
      case 'ECONNREFUSED': return 'connection-refused';
      case 'ECONNRESET': case 'EPIPE': return 'connection-reset';
      case 'ETIMEDOUT': case 'ENETUNREACH': case 'EHOSTUNREACH': return 'network-timeout';
      case 'CERT_HAS_EXPIRED': case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
      case 'SELF_SIGNED_CERT_IN_CHAIN': case 'ERR_TLS_CERT_ALTNAME_INVALID': return 'tls';
    }

    const name = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'name')?.value : undefined;
    return name === 'KnexTimeoutError' ? 'acquisition-timeout' : undefined;
  }
}
