import { mkdir, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Consumption records survive container replacement on the approved /home mount. */
export class DurableFaultConsumption {
  constructor(private readonly directory: string) {}
  async prepare(): Promise<void> { await mkdir(this.directory, { recursive: true }); }
  async tryConsume(ruleId: string, phase: 'throttle' | 'defer' | 'pause'): Promise<boolean> {
    let handle;
    try { handle = await open(this.path(ruleId, phase), 'wx', 0o600); }
    catch (error) { if (hasCode(error, 'EEXIST')) return false; throw error; }
    try {
      await handle.writeFile(JSON.stringify({ consumedAt: new Date().toISOString(), phase }));
      await handle.sync();
    } finally { await handle.close(); }
    return true;
  }
  async wasConsumed(ruleId: string, phase: 'defer'): Promise<boolean> {
    let record: string;
    try { record = await readFile(this.path(ruleId, phase), 'utf8'); }
    catch (error) { if (hasCode(error, 'ENOENT')) return false; throw error; }
    // A failed write remains reserved (never rearmed), but cannot arm a later pause.
    if (!isCompleteRecord(record, phase)) throw new Error('Acceptance consumption record is incomplete.');
    return true;
  }
  private path(ruleId: string, phase: string): string {
    if (!/^[a-f0-9-]{36}$/i.test(ruleId)) throw new Error('Invalid consumption identity.');
    return join(this.directory, `${ruleId}-${phase}.json`);
  }
}
function isCompleteRecord(raw: string, phase: string): boolean {
  try {
    const record: unknown = JSON.parse(raw);
    return typeof record === 'object' && record !== null && 'phase' in record && record.phase === phase
      && 'consumedAt' in record && typeof record.consumedAt === 'string' && Number.isFinite(Date.parse(record.consumedAt));
  } catch { return false; }
}
function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}
