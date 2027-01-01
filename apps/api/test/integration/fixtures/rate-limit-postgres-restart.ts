import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import knex from 'knex';
import { localDocker } from './docker-cli.js';

const command = promisify(execFile);

export interface RestartServerDependencies {
  docker: (...arguments_: string[]) => Promise<void>;
  loopbackPort: () => Promise<number>;
  waitForServer: (url: string) => Promise<void>;
}

function restartDependencies(): RestartServerDependencies {
  const cli = localDocker(process.env.BILLING_TEST_DOCKER_CLI);
  return {
    docker: async (...arguments_) => {
      await command(cli.executable, cli.args(...arguments_), { env: cli.env, timeout: 60000 });
    },
    loopbackPort,
    waitForServer
  };
}

// Own a separate server, not the shared integration server or retained services.
export async function disposableRestartServer(dependencies = restartDependencies()) {
  const name = 'billing-limiter-restart-' + randomUUID();
  const password = randomBytes(24).toString('hex');
  const port = await dependencies.loopbackPort();
  const { docker, waitForServer } = dependencies;
  let created = false;

  const cleanup = async () => {
    if (!created) return;

    await docker('rm', '-f', '-v', name);
    created = false;
  };

  try {
    await docker('create', '--name', name, '-e', 'POSTGRES_USER=billing_test',
      '-e', 'POSTGRES_PASSWORD=' + password, '-e', 'POSTGRES_DB=billing_integrity_restart',
      '-p', `127.0.0.1:${port}:5432`, 'postgres:18-alpine');
    created = true;

    await docker('start', name);

    const url = `postgresql://billing_test:${password}@127.0.0.1:${port}/billing_integrity_restart`;
    await waitForServer(url);

    return {
      url,
      cleanup,
      restart: async () => {
        await docker('restart', name);
        await waitForServer(url);
      }
    };
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Owned PostgreSQL startup and cleanup failed.');
    }

    throw error;
  }
}

async function loopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  if (!address || typeof address === 'string') throw new Error('Owned PostgreSQL port invalid.');
  return address.port;
}

async function waitForServer(url: string): Promise<void> {
  const database = knex({ client: 'pg', connection: url, pool: { min: 0, max: 1 }, acquireConnectionTimeout: 500 });
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await database.raw('SELECT 1').then(() => true).catch(() => false)) return;
      await delay(100);
    }
    throw new Error('Owned PostgreSQL startup deadline exceeded.');
  } finally {
    await database.destroy();
  }
}
