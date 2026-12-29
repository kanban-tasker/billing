import { expect } from 'chai';
import express from 'express';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { createBillingConfigServiceFromObject } from '../../../src/config.js';
import { StartupStageDiagnostics } from '../../../src/telemetry/StartupStageDiagnostics.js';

function listenFromActualEntrypoint(host?: string, options: {
  port?: number;
  log?: (message: string) => void;
  error?: (message: string) => void;
  shutdown?: () => Promise<void>;
  exit?: (code: number) => void;
  stage?: (event: { outcome: string }) => void;
} = {}): Server {
  const source = readFileSync(new URL('../../../src/startApplication.ts', import.meta.url), 'utf8');
  const parsed = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);

  const declarations = parsed.statements.filter((statement) =>
    ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) =>
      ts.isIdentifier(declaration.name) && ['port', 'host', 'finishListening', 'server'].includes(declaration.name.text)
    )
  );

  expect(declarations.some((statement) => statement.getText(parsed).includes('app.listen'))).to.equal(true);

  const actual = ts.transpileModule(declarations.map((statement) => statement.getText(parsed)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext }
  }).outputText;

  const config = createBillingConfigServiceFromObject({ http: host ? { host } : {} });

  return runInNewContext(actual + '\nserver;', {
    app: express(),
    startup: new StartupStageDiagnostics(options.stage ?? (() => undefined)),
    configService: {
      getNumber: () => options.port ?? 0,
      getOptionalString: (key: string) => config.getOptionalString(key)
    },
    console: { log: options.log ?? (() => undefined), error: options.error ?? (() => undefined) },
    shutdown: options.shutdown,
    process: { exit: options.exit }
  }) as Server;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

describe('HTTP listener binding', () => {
  for (const drainFails of [false, true]) {
    it(`reports occupied-port failure and exits after ${drainFails ? 'failed' : 'successful'} drain`, async () => {
      const occupied = listenFromActualEntrypoint('127.0.0.1');
      await once(occupied, 'listening');
      const address = occupied.address();
      if (!address || typeof address === 'string') throw new Error('TCP listener required');
      const logs: string[] = [];
      const errors: string[] = [];
      const outcomes: string[] = [];
      const order: string[] = [];
      let rejected: Server | undefined;
      try {
        rejected = listenFromActualEntrypoint('127.0.0.1', {
          port: address.port,
          log: message => logs.push(message),
          error: message => errors.push(message),
          stage: event => outcomes.push(event.outcome),
          shutdown: async () => {
            order.push('drain');
            if (drainFails) throw new Error('Synthetic drain failure');
          },
          exit: code => { order.push(`exit:${code}`); }
        });
        await once(rejected, 'error');
        await new Promise(resolve => setImmediate(resolve));
        expect(rejected.listening).to.equal(false);
        expect(logs).to.deep.equal([]);
        expect(outcomes).to.deep.equal(['started', 'failed']);
        expect(errors.map(message => JSON.parse(message))).to.deep.equal([
          { event: 'billing-http-listen-failed', code: 'EADDRINUSE' }
        ]);
        expect(order).to.deep.equal(['drain', 'exit:1']);
      } finally {
        if (rejected?.listening) await close(rejected);
        await close(occupied);
      }
    });
  }

  it('binds the actual entrypoint listener exclusively to explicit loopback', async () => {
    const server = listenFromActualEntrypoint('127.0.0.1');

    try {
      await once(server, 'listening');

      const address = server.address();

      expect(address).to.be.an('object');
      expect(address && typeof address !== 'string' && address.address).to.equal('127.0.0.1');
    } finally {
      await close(server);
    }
  });

  it('preserves the platform default when no host is configured', async () => {
    const server = listenFromActualEntrypoint();

    try {
      await once(server, 'listening');

      const address = server.address();

      expect(address).to.be.an('object');
      expect(address && typeof address !== 'string' && address.address).to.be.oneOf(['::', '0.0.0.0']);
    } finally {
      await close(server);
    }
  });

  it('rejects an empty configured host while leaving it optional', () => {
    expect(createBillingConfigServiceFromObject({}).getOptionalString('http.host')).to.equal(undefined);
    expect(() => createBillingConfigServiceFromObject({ http: { host: ' ' } })).to.throw();
  });
});
