import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { ChildProcess, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import path from 'node:path';
import { parseV2Config } from '../config/v2.js';
import { createAdapterFactory, createReadAdapter } from '../runtime/adapters.js';
import { SafeError } from '../runtime/errors.js';
import { LocalSshTunnel } from '../runtime/local-ssh-tunnel.js';
import { SourceRegistry } from '../runtime/sources.js';
import { localClientKey, sshFixture } from './helpers/ssh.js';

const nativeSsh = process.platform !== 'win32' && /OpenSSH/.test(
  spawnSync(process.platform === 'darwin' ? '/usr/bin/ssh' : 'ssh', ['-V'], { encoding: 'utf8' }).stderr ?? '');

test('local SSH excludes TLS references from unused sources and picks up newly registered names on reconnect',
  { skip: process.platform === 'win32' }, async t => {
    const source = { id: 'ssh', engine: 'mysql', host: 'db.internal.example', database: 'reports',
      username: 'reader', password: 'fixture', tls: { mode: 'disabled' }, ssh: { host: 'reports-bastion' } };
    const unused = (id: string) => ({ ...source, id, ssh: undefined, tls: { mode: 'verify_identity',
      certFile: '/unused/fixture.pem', keyRef: 'env:KEY_' + id, passphraseRef: 'env:PIN_' + id } });
    const instance = { name: 'ssh-env', environment: 'test' };
    const config = parseV2Config({ version: 4, instance, sources: [source, unused('one')] });
    const seen: string[][] = [];
    t.mock.method(LocalSshTunnel.prototype, 'connect', async function (this: LocalSshTunnel) {
      seen.push(Array.from(this['options'].tlsSecretEnv ?? []).sort());
      throw new SafeError('SSH_UNAVAILABLE');
    });
    for (const build of [createReadAdapter, createAdapterFactory()]) {
      const adapter = await build(config.sources[0], config);
      await assert.rejects(adapter.connect(), { code: 'SSH_UNAVAILABLE' });
    }
    const registry = new SourceRegistry(config, createAdapterFactory());
    try {
      const acquire = () => registry.acquire('ssh', new AbortController().signal);
      await assert.rejects(acquire(), { code: 'SSH_UNAVAILABLE' });
      registry.addReadOnlySources(parseV2Config({ version: 4, instance, sources: [unused('two')] }).sources);
      const afterBackoff = Date.now() + 1000;
      t.mock.method(Date, 'now', () => afterBackoff);
      await assert.rejects(acquire(), { code: 'SSH_UNAVAILABLE' });
      const original = ['KEY_one', 'PIN_one'];
      assert.deepEqual(seen, [original, original, original, ['KEY_one', 'KEY_two', 'PIN_one', 'PIN_two']]);
    } finally { await registry.close(); }
  });

test('native SSH reads an alias, verifies known_hosts and uses local key or referenced password', {
  skip: nativeSsh ? false : 'OpenSSH client unavailable', timeout: 20000,
}, async t => {
  const directory = await mkdtemp('/tmp/dbm-ssh-test-');
  const echo = createServer(socket => socket.pipe(socket));
  echo.listen(0, '127.0.0.1');
  await once(echo, 'listening');
  const address = echo.address();
  assert.ok(address && typeof address !== 'string');
  const fixture = await sshFixture({ port: address.port });
  try {
    const configFile = path.join(directory, 'config');
    const keyFile = path.join(directory, 'identity');
    const knownHosts = path.join(directory, 'known_hosts');
    const unwanted = path.join(directory, 'unwanted');
    await writeFile(keyFile, localClientKey.private.trimEnd() + '\n', { mode: 0o600 });
    await writeFile(configFile, [
      'Host reports-bastion', '  HostName 127.0.0.1', '  User tunnel', '  Port ' + fixture.config.port,
      '  IdentitiesOnly yes', '  IdentityFile ' + keyFile, '  GlobalKnownHostsFile /dev/null',
      '  UserKnownHostsFile ' + knownHosts, '  LocalForward ' + unwanted + ' 127.0.0.1:1',
    ].join('\n') + '\n', { mode: 0o600 });
    const target = { host: 'db.internal.example', port: 3306 };
    const tlsSecretEnv = new Set(['FIXTURE_TLS_KEY', 'FIXTURE_TLS_PIN']);
    for (const name of [...tlsSecretEnv, 'FIXTURE_KEEP']) {
      const original = process.env[name];
      process.env[name] = 'fixture';
      t.after(() => { if (original === undefined) delete process.env[name]; else process.env[name] = original; });
    }
    // Observe both spawn() and execFile() immediately before starting the real SSH processes.
    type Options = { args: string[]; envPairs: string[] };
    const prototype = ChildProcess.prototype as unknown as { spawn(options: Options): number };
    const spawn = prototype.spawn;
    const children: string[] = [];
    t.mock.method(prototype, 'spawn', function (this: typeof prototype, options: Options) {
      children.push(options.args.includes('-M') ? 'master' : 'forward');
      assert.ok(options.envPairs.includes('FIXTURE_KEEP=fixture'));
      assert.ok(!options.envPairs.some(item => tlsSecretEnv.has(item.split('=', 1)[0])));
      return spawn.call(this, options);
    });
    const create = (password?: string) => new LocalSshTunnel('reports-bastion', target, 3000, 2, { configFile, password, tlsSecretEnv });
    const untrusted = create();
    try {
      await assert.rejects(untrusted.connect(), { code: 'SSH_HOST_KEY_MISMATCH' });
      assert.equal(fixture.authAttempts(), 0);
    } finally { await untrusted.close(); }
    await writeFile(knownHosts, '[127.0.0.1]:' + fixture.config.port + ' ' + fixture.hostPublicKey.trim() + '\n');
    for (const password of [undefined, 'fixture-ssh-password']) {
      const tunnel = create(password);
      try {
        children.length = 0;
        const endpoint = await tunnel.connect();
        assert.deepEqual(children, ['master', 'forward']);
        for (const name of tlsSecretEnv) assert.equal(process.env[name], 'fixture');
        await assert.rejects(readFile(unwanted), { code: 'ENOENT' });
        const socket = createConnection(endpoint);
        try {
          await once(socket, 'connect');
          socket.write('test payload');
          const [data] = await once(socket, 'data');
          assert.equal(String(data), 'test payload');
          assert.equal(fixture.targets.at(-1)?.destIP, target.host);
          assert.equal(fixture.targets.at(-1)?.destPort, target.port);
        } finally { socket.destroy(); }
        const lost = new Promise<string>(resolve => { tunnel.onDisconnect = resolve; });
        fixture.disconnect();
        assert.equal(await lost, 'SSH_UNAVAILABLE');
      } finally { await tunnel.close(); }
    }
    const rejected = create('bad-fixture-password');
    try { await assert.rejects(rejected.connect(), { code: 'SSH_AUTH_FAILED' }); }
    finally { await rejected.close(); }
  } finally {
    await fixture.close();
    await new Promise<void>(resolve => echo.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
