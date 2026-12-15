import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { ChildProcess, spawnSync } from 'node:child_process';
import { access, constants, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { parseV2Config } from '../config/v2.js';
import { createAdapterFactory, createReadAdapter } from '../runtime/adapters.js';
import { ConfigReload } from '../runtime/config-reload.js';
import { SafeError } from '../runtime/errors.js';
import { askpassProgram } from '../runtime/ssh-askpass.js';
import { LocalSshTunnel } from '../runtime/local-ssh-tunnel.js';
import { SourceRegistry } from '../runtime/sources.js';
import { localClientKey, sshFixture } from './helpers/ssh.js';

const nativeSsh = process.platform !== 'win32' && /OpenSSH/.test(
  spawnSync(process.platform === 'darwin' ? '/usr/bin/ssh' : 'ssh', ['-V'], { encoding: 'utf8' }).stderr ?? '');

test('only a local password alias schedules a single offline helper check, including after reload',
  { skip: process.platform !== 'darwin' }, async t => {
    const dir = await mkdtemp('/tmp/dbm-check-');
    const file = path.join(dir, 'config.json');
    const source = { id: 'sql', engine: 'mysql', host: 'db.internal.example', database: 'demo', username: 'reader',
      passwordRef: 'env:UNUSED_DB_PASSWORD', tls: { mode: 'disabled' } };
    const config = { version: 4, instance: { name: 'test', environment: 'test' }, sources: [
      source, { ...source, id: 'key', ssh: { host: 'alias' } },
      { ...source, id: 'pinned', ssh: { host: 'bastion', port: 22, username: 'test', hostKeySha256: 'SHA256:' + 'A'.repeat(43),
        auth: { method: 'password', passwordRef: 'env:UNUSED_PINNED_PASSWORD' } } },
    ] };
    const opened: string[] = [];
    const registry = new SourceRegistry(parseV2Config(config), async settings => ({
      async connect() { opened.push(settings.id); }, async close() {}, async *read() { yield { ok: true }; },
    }));
    const reload = new ConfigReload(file, registry);
    t.after(async () => { await reload.close(); await rm(dir, { recursive: true, force: true }); });
    type Options = { args: string[]; envPairs: string[] };
    const prototype = ChildProcess.prototype as unknown as { spawn(options: Options): number };
    const spawn = prototype.spawn;
    const launches: Options[] = [];
    let helper!: ChildProcess;
    t.mock.method(prototype, 'spawn', function (this: ChildProcess, options: Options) {
      launches.push({ args: options.args, envPairs: options.envPairs });
      // Hold only the offline check. A failed check must still allow normal login.
      helper = this;
      return spawn.call(this, Object.assign({}, options, { file: process.execPath,
        args: [process.execPath, '-e', 'setTimeout(() => {}, 10000)'] }));
    });
    t.after(() => { helper?.kill(); });
    await reload.start();
    assert.equal(launches.length, 0);
    for (const id of ['first', 'second']) {
      const ssh = { host: 'alias', passwordRef: 'env:UNUSED_ALIAS_PASSWORD' };
      await writeFile(file, JSON.stringify({ ...config, sources: [...config.sources, { ...source, id, ssh },
        { ...source, id: 'short', ssh, budgets: { queueTimeoutMs: 5 } },
        { ...source, id: 'pressure', ssh, budgets: { queueTimeoutMs: 30 } }] }), { mode: 0o600 });
      await reload.recheck();
      assert.equal(reload.error, undefined);
      assert.equal(registry.get(id).status, 'disconnected');
    }
    assert.equal(registry.connectionStatus().reserved, 0);
    for (let i = 0; i < 100 && !launches.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(launches.length, 1);
    const program = launches[0].args[0];
    const bundled = fileURLToPath(new URL('../runtime/ssh-askpass.sh', import.meta.url));
    assert.deepEqual(launches, [{ args: [program, '--check'], envPairs: [] }]);
    if (await access(bundled, constants.X_OK).then(() => true, () => false)) assert.equal(program, bundled);
    else {
      assert.equal((await stat(path.dirname(program))).mode & 0o077, 0);
      assert.equal((await stat(program)).mode & 0o777, 0o700);
      assert.equal(await readFile(program, 'utf8'), askpassProgram);
    }
    const acquire = async (id: string, signal = new AbortController().signal) => (await registry.acquire(id, signal)).release();
    const controller = new AbortController();
    const first = acquire('second', controller.signal);
    const second = acquire('second');
    await nextTurn();
    assert.deepEqual(opened, []);
    assert.equal(registry.connectionStatus().reserved, 0);
    assert.equal(registry.globalLimiter.snapshot().active, 0);
    controller.abort();
    await assert.rejects(first, { name: 'AbortError' });
    for (const id of ['sql', 'key', 'short']) await acquire(id);
    assert.deepEqual(opened, ['sql', 'key', 'short']);
    // Capacity can fill while a password login is waiting. A late arrival
    // must still be able to trigger idle reclamation before the deadline.
    const pressure = acquire('pressure');
    await nextTurn();
    await acquire('pinned');
    await Promise.all([pressure, second]);
    assert.deepEqual(opened.slice(3).sort(), ['pinned', 'pressure', 'second']);
    assert.equal(registry.connectionStatus().reserved, registry.connectionStatus().maxConnections);
    // Production checks are unref'ed. Keep this fixture alive until teardown.
    helper.ref();
    const closed = once(helper, 'close');
    helper.kill();
    await closed;
    assert.equal(launches.length, 1);
  });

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
    const prompts: Array<{ program: string; socket: string }> = [];
    t.mock.method(prototype, 'spawn', function (this: typeof prototype, options: Options) {
      children.push(options.args.includes('-M') ? 'master' : 'forward');
      assert.ok(options.envPairs.includes('FIXTURE_KEEP=fixture'));
      assert.ok(!options.envPairs.some(item => tlsSecretEnv.has(item.split('=', 1)[0])));
      assert.ok(![...options.args, ...options.envPairs].some(item => item.includes('fixture-ssh-password') || item.includes('bad-fixture-password')));
      if (options.envPairs.includes('SSH_ASKPASS_REQUIRE=force') && options.args.includes('-M')) {
        const env = (name: string) => options.envPairs.find(pair => pair.startsWith(name + '='))!.slice(name.length + 1);
        assert.equal(env('DB_MCP_ASKPASS_NODE'), process.execPath);
        prompts.push({ program: env('SSH_ASKPASS'), socket: env('DB_MCP_ASKPASS_SOCKET') });
      }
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
    assert.equal(prompts.length, 2);
    assert.notEqual(prompts[0].socket, prompts[1].socket);
    const bundled = fileURLToPath(new URL('../runtime/ssh-askpass.sh', import.meta.url));
    const executable = await access(bundled, constants.X_OK).then(() => true, () => false);
    for (const { program, socket } of prompts) {
      if (executable) assert.equal(program, bundled);
      else if (path.dirname(program) === path.dirname(socket)) assert.equal(path.basename(program), 'askpass');
      else {
        assert.equal(process.platform, 'darwin');
        assert.equal(program, prompts[0].program);
        assert.equal(await readFile(program, 'utf8'), askpassProgram);
      }
      await assert.rejects(access(path.dirname(socket)), { code: 'ENOENT' });
    }
  } finally {
    await fixture.close();
    await new Promise<void>(resolve => echo.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
