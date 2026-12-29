import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { insertAndReturnId, stringifyJson } from '../../../../db/knex.js';
import type { ServiceIdentityCreateInput, ServiceIdentityUpdateInput } from '../../application/ServiceIdentityDtos.js';

@injectable()
export class ServiceIdentityDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  list(): Promise<Record<string, unknown>[]> {
    return this.db('billing_service_identities').orderBy('display_name');
  }

  findById(id: string | number): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_service_identities').where({ id: id! }).first();
  }

  findEnabledEntraByClientId(clientId: string): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_service_identities').where({ issuer: 'entra', external_client_id: clientId, enabled: true }).first();
  }

  async create(input: ServiceIdentityCreateInput): Promise<Record<string, unknown>> {
    const id = await insertAndReturnId(this.db, 'billing_service_identities', {
      issuer: 'entra',
      external_client_id: input.externalClientId,
      external_subject: input.externalSubject ?? null,
      display_name: input.displayName,
      product_code: input.productCode,
      allowed_scopes_json: stringifyJson(input.allowedScopes),
      enabled: input.enabled
    });
    return this.findById(id) as Promise<Record<string, unknown>>;
  }

  async update(id: string | number, input: ServiceIdentityUpdateInput): Promise<Record<string, unknown> | undefined> {
    const update: Record<string, unknown> = { updated_at: this.db.fn.now() };
    if (input.externalClientId !== undefined) update.external_client_id = input.externalClientId;
    if (input.externalSubject !== undefined) update.external_subject = input.externalSubject ?? null;
    if (input.displayName !== undefined) update.display_name = input.displayName;
    if (input.productCode !== undefined) update.product_code = input.productCode;
    if (input.allowedScopes !== undefined) update.allowed_scopes_json = stringifyJson(input.allowedScopes);
    if (input.enabled !== undefined) update.enabled = input.enabled;
    await this.db('billing_service_identities').where({ id: id! }).update(update);
    return this.findById(id!);
  }
}
