import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';

export interface AzureMigrationBinding {
  operationId: string;
  image: string;
  expiresAt: string;
}

/** Private, single-runner handoff. Contains no credential and never runs a migration. */
export class AzureMigrationHandoff {
  private readonly directory: string;

  constructor(private readonly binding: AzureMigrationBinding, root = tmpdir()) {
    if (!/^[a-f0-9]{32}$/.test(binding.operationId) ||
        !/^[a-z0-9.-]+\.azurecr\.io\/billing-api@sha256:[a-f0-9]{64}$/.test(binding.image) ||
        !Number.isFinite(Date.parse(binding.expiresAt))) {
      throw new Error('Invalid migration handoff binding.');
    }
    this.assertLive();
    this.directory = join(root, `billing-migration-${binding.operationId}`);
  }

  async ready(): Promise<void> {
    this.assertLive();
    await mkdir(this.directory, { mode: 0o700 });
    await writeFile(join(this.directory, 'ready.json'), JSON.stringify(this.binding), { flag: 'wx', mode: 0o600 });
  }

  async authorize(): Promise<void> {
    await this.verifyReady();
    const pending = join(this.directory, 'authorization.pending');
    await writeFile(pending, JSON.stringify(this.binding), { flag: 'wx', mode: 0o600 });
    try {
      this.assertLive();
      // Publish a complete record atomically and never overwrite an earlier grant.
      await link(pending, join(this.directory, 'authorized.json'));
    } finally { await unlink(pending); }
  }

  async verifyReady(): Promise<void> {
    this.assertLive();
    const ready = await this.readBinding('ready.json');
    if (!ready) throw new Error('Migration runner is not prepared.');
    this.assertLive();
  }

  async waitForAuthorization(): Promise<void> {
    for (;;) {
      this.assertLive();
      if (await this.readBinding('authorized.json')) {
        this.assertLive();
        return;
      }
      await pause(Math.min(500, Date.parse(this.binding.expiresAt) - Date.now()));
    }
  }

  private async readBinding(name: string): Promise<boolean> {
    let raw: string;
    try { raw = await readFile(join(this.directory, name), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw new Error('Migration handoff cannot be read.');
    }
    if (raw !== JSON.stringify(this.binding)) throw new Error('Migration handoff binding mismatch.');
    return true;
  }

  private assertLive(): void {
    const remaining = Date.parse(this.binding.expiresAt) - Date.now();
    if (remaining <= 0 || remaining > 1_800_000) throw new Error('Migration handoff expired or exceeds its bound.');
  }
}
