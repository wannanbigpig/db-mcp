import assert from 'node:assert/strict';
import { verifyIdlePing } from './helpers/idle-ping.js';
import { execFile } from 'node:child_process';
import { createPrivateKey, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fixtureSourceSelection, sourceSelectionCapabilities } from './helpers/source-selection.js';
import { sshFixture } from './helpers/ssh.js';
import { createMutualTlsFixture } from './helpers/tls.js';

const exec = promisify(execFile);
const clickHouseImage = process.env.DB_MCP_CLICKHOUSE_TEST_IMAGE ?? 'clickhouse/clickhouse-server:25.8.33.6-alpine';

async function docker(...args: string[]) {
  try { return (await exec('docker', args, { timeout: 120_000 })).stdout.trim(); }
  catch (error) {
    const detail = String((error as { stderr?: string }).stderr ?? '').replace(/test_[0-9a-f]{32}/g, '[REDACTED_SECRET]');
    throw new Error('Isolated TLS fixture ' + args[0] + ' failed: ' + detail);
  }
}

async function postgresOptions(directory: string, password: string) {
  // Two HBA rules on one listener distinguish TLS from certificate + password.
  const hba = join(directory, 'pg_hba.conf');
  const seed = join(directory, 'seed.sql');
  await writeFile(hba, [
    'local all all trust',
    'hostssl all reader all scram-sha-256 clientcert=verify-full',
    'hostssl all all all scram-sha-256',
  ].join('\n') + '\n');
  await writeFile(seed, `
    CREATE ROLE reader LOGIN PASSWORD '${password}';
    CREATE ROLE oneway LOGIN PASSWORD '${password}';
    CREATE VIEW transport AS SELECT ssl, client_dn, issuer_dn FROM pg_stat_ssl WHERE pid = pg_backend_pid();
    GRANT SELECT ON transport TO reader, oneway;
  `);
  return ['-e', 'POSTGRES_PASSWORD=' + password, '-v', hba + ':/fixture/pg_hba.conf:ro',
    '-v', seed + ':/docker-entrypoint-initdb.d/seed.sql:ro', '--entrypoint', 'sh', 'postgres:17.9-alpine', '-ec',
    'cp /fixture/server.key /tmp/server.key && chown postgres /tmp/server.key && chmod 600 /tmp/server.key && ' +
    'exec docker-entrypoint.sh postgres -c hba_file=/fixture/pg_hba.conf -c ssl=on ' +
    '-c ssl_cert_file=/fixture/server.pem -c ssl_key_file=/tmp/server.key -c ssl_ca_file=/fixture/ca.pem'];
}

async function clickHouseOptions(directory: string, password: string, strict: boolean) {
  const config = join(directory, 'tls.xml');
  await writeFile(config, `<clickhouse>
    <https_port>8443</https_port>
    <openSSL><server replace="replace">
      <certificateFile>/fixture/server.pem</certificateFile>
      <privateKeyFile>/tmp/server.key</privateKeyFile>
      <caConfig>/fixture/ca.pem</caConfig>
      <verificationMode>${strict ? 'strict' : 'none'}</verificationMode>
      <loadDefaultCAFile>false</loadDefaultCAFile>
    </server></openSSL>
  </clickhouse>`);
  return ['-e', 'CLICKHOUSE_USER=reader', '-e', 'CLICKHOUSE_PASSWORD=' + password,
    '-v', config + ':/etc/clickhouse-server/config.d/tls.xml:ro', '--entrypoint', 'sh', clickHouseImage, '-ec',
    'cp /fixture/server.key /tmp/server.key && chown clickhouse /tmp/server.key && chmod 600 /tmp/server.key && exec /entrypoint.sh'];
}

for (const [engine, strict] of [['postgres', true], ['clickhouse', false], ['clickhouse', true]] as const) {
  test('isolated ' + engine + (strict ? ' mTLS and SSH with client certificate enforcement' : ' HTTPS with server identity'),
    { skip: process.env.DB_MCP_DOCKER_TESTS !== '1', timeout: 210_000 }, async () => {
      const directory = await mkdtemp(join(tmpdir(), 'db-mcp-relational-tls-'));
      const name = 'db-mcp-test-tls-' + engine + '-' + randomUUID().slice(0, 8);
      const password = 'test_' + randomUUID().replaceAll('-', '');
      const pg = engine === 'postgres';
      const nativePort = pg ? '5432' : '8443';
      const client = new Client({ name, version: '1' }, { capabilities: sourceSelectionCapabilities });
      const choose = fixtureSourceSelection(client);
      let ssh: Awaited<ReturnType<typeof sshFixture>> | undefined;
      let container: string | undefined;
      try {
        const pem = await createMutualTlsFixture(directory);
        const options = pg ? await postgresOptions(directory, password) : await clickHouseOptions(directory, password, strict);
        container = await docker('run', '--rm', '-d', '--name', name, '--label', 'db-mcp.isolated-test=true', '-p', '127.0.0.1::' + nativePort,
          '-v', pem.trustFile + ':/fixture/ca.pem:ro', '-v', pem.serverKeyFile + ':/fixture/server.key:ro',
          '-v', pem.serverCertFile + ':/fixture/server.pem:ro', ...options);
        const port = Number((await docker('port', container, nativePort)).split(':').at(-1));
        assert.ok(Number.isInteger(port) && port > 0);
        const probe = pg ? 'pg_isready -h 127.0.0.1 -U postgres' :
          'clickhouse client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" --query "SELECT 1"';
        for (let attempt = 1; ; attempt++) {
          try { await docker('exec', container, 'sh', '-ec', probe); break; }
          catch (error) { if (attempt >= 60) throw error; await sleep(500); }
        }
        ssh = await sshFixture({ port });
        const tls = { mode: 'verify_identity', caFile: pem.caFile };
        const chained = { ...tls, certFile: pem.chainFile, keyRef: 'file:' + pem.chainKeyFile };
        const base = { engine, host: '127.0.0.1', port, username: 'reader', database: pg ? 'postgres' : 'system',
          passwordRef: 'env:DB_MCP_TLS_PASSWORD', tls: strict ? { ...tls, certFile: pem.certFile, keyRef: 'file:' + pem.keyFile } : tls };
        await verifyIdlePing({ ...base, passwordRef: undefined, password });
        const passphrase = randomUUID();
        const env: Record<string, string> = { DB_MCP_TLS_PASSWORD: password, DB_MCP_SSH_FIXTURE: 'fixture-ssh-password' };
        if (strict) {
          env.DB_MCP_TLS_PASSPHRASE = passphrase;
          for (const [variable, file] of [['DB_MCP_TLS_KEY', pem.keyFile], ['DB_MCP_TLS_CHAIN_KEY', pem.chainKeyFile]]) {
            env[variable] = createPrivateKey(await readFile(file)).export({
              type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase,
            }).toString();
          }
        }
        const filename = join(directory, 'config.json');
        await writeFile(filename, JSON.stringify({ version: 4, instance: { name, environment: 'test' }, sources: [
          { ...base, id: 'direct' },
          { ...base, id: 'via_ssh', host: 'localhost', ssh: ssh.config, tls: strict ?
            { ...base.tls, keyRef: 'env:DB_MCP_TLS_KEY', passphraseRef: 'env:DB_MCP_TLS_PASSPHRASE' } : tls },
          { ...base, id: 'wrong_host', host: 'wrong.example.invalid', ssh: ssh.config },
          { ...base, id: 'wrong_ca', tls: { ...base.tls, caFile: pem.otherCaFile } },
          ...(strict ? [
            { ...base, id: 'missing_cert', tls },
            { ...base, id: 'other_issuer', tls: { ...base.tls, certFile: pem.alternateCertFile } },
            { ...base, id: 'chain_direct', tls: chained },
            { ...base, id: 'chain_ssh', host: 'localhost', ssh: ssh.config, tls:
              { ...chained, keyRef: 'env:DB_MCP_TLS_CHAIN_KEY', passphraseRef: 'env:DB_MCP_TLS_PASSPHRASE' } },
          ] : []),
          ...(pg ? [{ ...base, id: 'server_tls', username: 'oneway', tls }] : []),
        ] }));
        const args = [fileURLToPath(new URL('../index.js', import.meta.url)), '--config', filename];
        // The alternate certificate must load with the same client key before testing the server's trust policy.
        if (strict) assert.match((await exec(process.execPath, [...args, '--check'], { env })).stderr, /CONFIG_VALID/);
        await client.connect(new StdioClientTransport({ command: process.execPath, args, env, stderr: 'pipe' }));
        const call = async (name: 'select_rows' | 'ping', sourceId: string, denied = false) => {
          choose(sourceId);
          const result = await client.callTool({ name,
            arguments: name === 'ping' ? { sourceId } : { sourceId, table: pg ? 'transport' : 'one', limit: 1 } });
          const text = (result.content as Array<{ text: string }>)[0].text;
          assert.ok(!text.includes(password) && !text.includes(passphrase) && !text.includes(directory) && !text.includes('PRIVATE KEY'));
          assert.equal(result.isError, denied || undefined, sourceId + ' ' + text);
          return JSON.parse(text);
        };
        const read = (sourceId: string, denied = false) => call('select_rows', sourceId, denied);
        assert.equal(ssh.authAttempts(), 0);
        if (pg) assert.deepEqual((await read('server_tls')).rows, [{ ssl: true, client_dn: null, issuer_dn: null }]);
        const expected = pg ? [{ ssl: true, client_dn: '/CN=reader', issuer_dn: '/CN=fixture-ca' }] : [{ dummy: 0 }];
        assert.deepEqual((await read('direct')).rows, expected);
        assert.deepEqual((await call('ping', 'via_ssh')).rows, [{ ok: true }]);
        assert.deepEqual((await read('via_ssh')).rows, expected);
        assert.deepEqual((await call('ping', 'via_ssh')).rows, [{ ok: true }]);
        assert.ok(ssh.targets.some(target => target.destIP === 'localhost' && target.destPort === port));
        for (const invalid of ['wrong_host', 'wrong_ca']) {
          assert.equal((await read(invalid, true)).error.code, 'DATABASE_TLS_INVALID');
        }
        if (strict) {
          const independent = pg ? [{ ssl: true, client_dn: '/CN=reader', issuer_dn: '/CN=client-intermediate' }] : expected;
          assert.deepEqual((await read('chain_direct')).rows, independent);
          assert.deepEqual((await read('chain_ssh')).rows, independent);
          const code = (await read('missing_cert', true)).error.code;
          assert.equal(code, pg ? 'DATABASE_AUTH_FAILED' : 'DATABASE_TLS_INVALID');
          assert.equal((await read('other_issuer', true)).error.code, 'DATABASE_TLS_INVALID');
          assert.deepEqual((await read('direct')).rows, expected);
        }
      } finally {
        try { await client.close(); }
        finally {
          try { await ssh?.close(); }
          finally {
            try { if (container) await docker('rm', '-f', container); }
            finally { await rm(directory, { recursive: true, force: true }); }
          }
        }
      }
    });
}
