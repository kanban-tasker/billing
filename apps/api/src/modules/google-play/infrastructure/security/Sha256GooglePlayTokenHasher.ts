import { createHash } from 'node:crypto';
import { injectable } from 'inversify';
import type { GooglePlayTokenHasher } from '../../domain/GooglePlayTokenHasher.js';

@injectable()
export class Sha256GooglePlayTokenHasher implements GooglePlayTokenHasher {
  hash(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }
}
