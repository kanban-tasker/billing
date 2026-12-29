export interface ServiceIdentity {
  issuer: 'local' | 'entra';
  clientId: string;
  productCode: string;
  scopes: string[];
}

export interface AdminIdentity {
  subject: string;
  email: string | null;
  roles: string[];
}
