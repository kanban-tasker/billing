import { setTimeout as pause } from 'node:timers/promises';
import { AzureMigrationProcess } from '../../src/hosting/AzureMigrationProcess.js';

const mode = process.argv[2];
if (!['success', 'rejected', 'pending', 'skipped', 'flush-rejected', 'flush-pending'].includes(mode ?? '')) throw new Error('Unknown fixture mode.');
const lifecycle = new AzureMigrationProcess(new Date(Date.now() + (mode === 'pending' ? 1200 : 10_000)).toISOString());
// A referenced SDK housekeeping handle must not keep a completed CLI alive.
setInterval(() => undefined, 1000);
if (mode === 'skipped') await lifecycle.finish(0);
let status: 0 | 1 = 0;
try {
  await lifecycle.closeDatabase({ destroy: async () => {
    if (mode === 'rejected') throw new Error('private fixture credential');
    if (mode === 'pending') await new Promise<void>(() => undefined);
    await pause(25);
    console.log('fixture-database-destroyed');
  } });
} catch {
  status = 1;
  console.error('fixture-cleanup-failed');
}
if (mode === 'flush-rejected' || mode === 'flush-pending') {
  Object.defineProperty(process.stdout, 'write', { value: (_chunk: unknown, callback?: (error?: Error) => void) => {
    if (mode === 'flush-rejected') callback?.(new Error('private flush detail'));
    return true;
  } });
}
await lifecycle.finish(status);
