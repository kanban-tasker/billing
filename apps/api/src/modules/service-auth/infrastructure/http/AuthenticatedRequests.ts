import type { Request } from 'express';

import type { AdminIdentity, ServiceIdentity } from '../../domain/AuthTypes.js';

export interface BillingRequest extends Request {
  requestId?: string;
}

export interface ServiceRequest extends Request {
  serviceIdentity: ServiceIdentity;
}

export interface AdminRequest extends Request {
  adminIdentity: AdminIdentity;
}
