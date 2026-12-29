import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { insertAndReturnId, stringifyJson } from '../../../../db/knex.js';
import type { ServiceClientCreateInput, ServiceClientUpdateInput } from '../../application/ServiceClientDtos.js';

@injectable()
export class ServiceClientDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  list(): Promise<Record<string, unknown>[]> {
    return this.db('billing_service_clients').orderBy('client_id');
  }

  findById(id: string | number): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_service_clients').where({ id: id! }).first();
  }

  findByClientId(clientId: string): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_service_clients').where({ client_id: clientId, enabled: true }).first();
  }

  async create(input: ServiceClientCreateInput, secretHash: string): Promise<Record<string, unknown>> {
    const serviceClientId = await insertAndReturnId(this.db, 'billing_service_clients', {
      client_id: input.clientId,
      client_secret_hash: secretHash,
      product_code: input.productCode,
      allowed_scopes_json: stringifyJson(input.allowedScopes),
      enabled: input.enabled
    });
    return this.findById(serviceClientId!) as Promise<Record<string, unknown>>;
  }

  async rotateSecret(id: string | number, secretHash: string): Promise<Record<string, unknown> | undefined> {
    await this.db('billing_service_clients').where({ id: id! }).update({ client_secret_hash: secretHash, rotated_at: this.db.fn.now() });
    return this.findById(id!);
  }

  async update(id: string | number, input: ServiceClientUpdateInput): Promise<Record<string, unknown> | undefined> {
    const update: Record<string, unknown> = {};
    if (input.productCode !== undefined) update.product_code = input.productCode;
    if (input.allowedScopes !== undefined) update.allowed_scopes_json = stringifyJson(input.allowedScopes);
    if (input.enabled !== undefined) update.enabled = input.enabled;
    await this.db('billing_service_clients').where({ id: id! }).update(update);
    return this.findById(id!);
  }
}
