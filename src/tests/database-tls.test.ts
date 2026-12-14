import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { configJsonSchema, parseV2Config } from '../config/v2.js';
import { loadDatabaseTls } from '../runtime/database-tls.js';
import { connectionError } from '../runtime/errors.js';
import { createMutualTlsFixture, createTlsFixture } from './helpers/tls.js';

const instance = { name: 'mtls', environment: 'test' };
const source = { id: 'sales', engine: 'postgres', host: 'localhost', database: 'sales',
  username: 'reader', passwordRef: 'env:FIXTURE_PASSWORD' };
const config = (tls: object, base: object = source) => ({ version: 4, instance, sources: [{ ...base, tls }] });
const separateTlsDrivers = ['mysql', 'mariadb', 'postgres', 'clickhouse', 'redis', 'mongodb', 'elasticsearch'] as const;

test('certificate unknown alerts are TLS failures while plain disconnects remain ambiguous', () => {
  for (const code of ['ERR_SSL_SSL/TLS_ALERT_CERTIFICATE_UNKNOWN', 'ERR_SSL_SSLV3_ALERT_CERTIFICATE_UNKNOWN']) {
    assert.equal(connectionError({ code }, 'elasticsearch').code, 'DATABASE_TLS_INVALID');
    assert.equal(connectionError({ cause: { code } }, 'mongodb').code, 'DATABASE_TLS_INVALID');
  }
  assert.equal(connectionError({ code: 'ECONNRESET' }, 'mongodb').code, 'SOURCE_UNAVAILABLE');
});

test('client credentials require verified TLS, a full pair and an explicit CA for Oracle', () => {
  const verified = { mode: 'verify_identity' };
  const certFile = path.resolve('client.pem'), keyRef = 'env:KEY', passphraseRef = 'env:PIN';
  const pair = { certFile, keyRef };
  const caFile = path.resolve('ca.pem');
  const oracle = { ...source, engine: 'oracle' };
  for (const bad of [{ certFile }, { keyRef }, { passphraseRef }, { keyRef, passphraseRef }, { certFile, passphraseRef },
    { ...pair, certFile: 'relative' }, { ...pair, keyRef: 'file:relative' }, { ...pair, keyRef: 'inline' },
    { ...pair, passphraseRef: 'inline' }, { ...pair, passphrase: 'inline' }, { ...pair, rejectUnauthorized: false },
    { ...pair, mode: 'disabled' }]) {
    assert.throws(() => parseV2Config(config({ ...verified, ...bad })), { code: 'INVALID_CONFIG' });
  }
  assert.throws(() => parseV2Config(config({ ...verified, ...pair }, oracle)), { code: 'INVALID_CONFIG' });
  assert.throws(() => parseV2Config(config({ ...verified, caFile }, oracle)), { code: 'INVALID_CONFIG' });
  assert.throws(() => parseV2Config(config({ ...verified, ...pair },
    { engine: 'sqlite', id: 'local', filename: path.resolve('db.sqlite') })), { code: 'INVALID_CONFIG' });
  for (const tls of [verified, { ...verified, ...pair, caFile, passphraseRef }]) {
    const sources = [
      ...['mysql', 'mariadb', 'postgres', 'oracle', 'clickhouse', 'elasticsearch'].map(engine =>
        ({ ...source, id: engine, engine, database: engine === 'elasticsearch' ? 'default' : 'sales', tls })),
      { ...source, engine: 'redis', id: 'redis', database: 0, tls },
      { id: 'mongo', engine: 'mongodb', connectionStringRef: 'env:MONGO', database: 'sales', tls },
    ];
    for (const entry of parseV2Config({ version: 4, instance, sources }).sources) {
      assert.ok('tls' in entry);
      assert.deepEqual(entry.tls, tls);
    }
  }
  assert.match(JSON.stringify(configJsonSchema()), /"dependentRequired":\{"certFile":\["keyRef"\]/);
});

test('separate TLS options validate the complete CA bundle and client chain without mixing issuers',
  { skip: !process.getuid }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-pem-'));
    try {
      const files = await createMutualTlsFixture(dir);
      const combine = async (name: string, ...parts: string[]) => {
        const filename = path.join(dir, name);
        await writeFile(filename, parts.join('\n'), { mode: 0o600 });
        return filename;
      };
      const ca = await readFile(files.caFile, 'utf8'), client = await readFile(files.certFile, 'utf8');
      const invalid = await combine('invalid.pem', 'invalid certificate');
      const truncated = await combine('incomplete.pem', ca, '-----BEGIN CERTIFICATE-----', 'incomplete');
      const withKey = await combine('mixed.pem', ca, await readFile(files.keyFile, 'utf8'));
      const unrelated = await combine('unrelated.pem', client, await readFile(files.otherCaFile, 'utf8'));
      const incomplete = await combine('incomplete-chain.pem', client, '-----BEGIN CERTIFICATE-----');
      const trusted = await promisify(execFile)('openssl', ['x509', '-in', files.otherCaFile, '-trustout']);
      const caFile = await combine('bundle.pem', '# Trust bundle', ca, trusted.stdout.replaceAll('\n', '\r\n'));
      const one = { mode: 'verify_identity' as const, caFile };
      const mutual = { ...one, certFile: files.certFile, keyRef: 'file:' + files.keyFile };
      const split = { ...one, certFile: files.chainFile, keyRef: 'file:' + files.chainKeyFile };
      const trust = await readFile(caFile), chain = await readFile(files.chainFile);
      for (const engine of separateTlsDrivers) {
        assert.deepEqual(await loadDatabaseTls(one, engine), { ca: trust });
        const material = await loadDatabaseTls(split, engine);
        assert.deepEqual(material.ca, trust);
        assert.deepEqual(material.cert, chain);
        for (const bad of [{ ...one, caFile: invalid }, { ...one, caFile: withKey }, { ...one, caFile: truncated },
          { ...mutual, caFile: truncated }, { ...mutual, certFile: unrelated }, { ...mutual, certFile: incomplete }]) {
          await assert.rejects(loadDatabaseTls(bad, engine), { code: 'DATABASE_TLS_INVALID' }, engine);
        }
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

test('Oracle checks the signing key when a client issuer name occurs in the wallet trust bundle',
  { skip: !process.getuid }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-oracle-issuer-'));
    try {
      const first = await createTlsFixture(path.join(dir, 'first'));
      const second = await createTlsFixture(path.join(dir, 'second'));
      const certificate = async (file: string) => new X509Certificate(await readFile(file));
      const leaf = await certificate(second.certFile);
      const original = await certificate(first.certFile);
      assert.equal(leaf.issuer, original.issuer);
      assert.equal(leaf.subject, original.subject);
      assert.equal(leaf.serialNumber, original.serialNumber);
      assert.notEqual(leaf.fingerprint256, original.fingerprint256);
      assert.ok(leaf.checkPrivateKey(createPrivateKey(await readFile(second.keyFile))));
      assert.ok(leaf.verify((await certificate(second.caFile)).publicKey));
      assert.ok(!leaf.verify((await certificate(first.caFile)).publicKey));

      const tls = { mode: 'verify_identity' as const, certFile: second.certFile, keyRef: 'file:' + second.keyFile };
      const load = (caFile: string) => loadDatabaseTls({ ...tls, caFile }, 'oracle');
      await assert.rejects(load(first.caFile), { code: 'DATABASE_TLS_INVALID' });
      const filename = path.join(dir, 'config.json');
      await writeFile(filename, JSON.stringify(config({ ...tls, caFile: first.caFile }, { ...source, engine: 'oracle' })));
      await assert.rejects(promisify(execFile)(process.execPath,
        [path.resolve('dist/index.js'), '--config', filename, '--check'], { env: { FIXTURE_PASSWORD: 'fixture' } }),
      (error: { stderr: string }) => {
        assert.match(error.stderr, /DATABASE_TLS_INVALID/);
        assert.doesNotMatch(error.stderr, /fixture|client\.pem|PRIVATE KEY/);
        return true;
      });
      const bundle = path.join(dir, 'rotation.pem');
      await writeFile(bundle, Buffer.concat([await readFile(first.caFile), await readFile(second.caFile)]));
      const rotation = await load(bundle);
      assert.equal(rotation.ca?.toString().match(/-----BEGIN TRUSTED CERTIFICATE-----/g)?.length, 2);
      const separate = await load(second.otherCaFile);
      const expected = await promisify(execFile)('openssl', ['x509', '-in', second.otherCaFile, '-trustout']);
      assert.equal(separate.ca?.toString().trim(), expected.stdout.trim());
      assert.equal(separate.cert?.toString().trim(), leaf.toString().trim());
      // With separate options caFile verifies the server only. The actual
      // issuer in certFile must verify the leaf even if the names match.
      const wrongChain = path.join(dir, 'wrong-chain.pem');
      await writeFile(wrongChain, Buffer.concat([await readFile(second.certFile), await readFile(first.caFile)]));
      for (const engine of separateTlsDrivers) {
        await loadDatabaseTls({ ...tls, caFile: first.caFile }, engine);
        await assert.rejects(loadDatabaseTls({ ...tls, certFile: wrongChain }, engine), { code: 'DATABASE_TLS_INVALID' }, engine);
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

test('offline check verifies encrypted client keys, protects secrets and never dials the configured host',
  { skip: !process.getuid }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-offline-tls-'));
    try {
      const fixture = await createTlsFixture(dir);
      const { caFile, certFile, keyFile, serverKeyFile } = fixture;
      const passphrase = 'PRIVATE_FIXTURE_PIN';
      const key = createPrivateKey(await readFile(keyFile)).export({
        type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase,
      }).toString();
      const tls = { mode: 'verify_identity' as const, caFile, certFile, keyRef: 'env:PRIVATE_FIXTURE_KEY',
        passphraseRef: 'env:PRIVATE_FIXTURE_PIN' };
      const filename = path.join(dir, 'config.json');
      await writeFile(filename, JSON.stringify(config(tls, { ...source, host: 'offline.invalid' })));
      const check = (pin: string) => promisify(execFile)(process.execPath,
        [path.resolve('dist/index.js'), '--config', filename, '--check'], { env: { ...process.env, DB_MCP_CONFIG: '',
          FIXTURE_PASSWORD: 'PRIVATE_FIXTURE_PASSWORD', PRIVATE_FIXTURE_KEY: key, PRIVATE_FIXTURE_PIN: pin } });
      const redacted = /PRIVATE_FIXTURE|PRIVATE KEY|BEGIN CERTIFICATE|client\.pem|offline\.invalid|bad decrypt/i;
      const result = await check(passphrase);
      assert.match(result.stderr, /CONFIG_VALID/);
      assert.doesNotMatch(result.stderr + result.stdout, redacted);
      await assert.rejects(check('PRIVATE_FIXTURE_WRONG'), (e: { stdout: string; stderr: string }) => {
        assert.match(e.stderr, /DATABASE_TLS_INVALID/);
        assert.doesNotMatch(e.stderr + e.stdout, redacted);
        return true;
      });
      const files = { mode: tls.mode, caFile, certFile, keyRef: 'file:' + keyFile };
      const pinFile = path.join(dir, 'pin'), encryptedFile = path.join(dir, 'encrypted.key');
      await writeFile(pinFile, passphrase + '\n', { mode: 0o600 });
      await writeFile(encryptedFile, key, { mode: 0o600 });
      const encrypted = { ...files, keyRef: 'file:' + encryptedFile };
      assert.deepEqual(await loadDatabaseTls({ ...encrypted, passphraseRef: 'file:' + pinFile }, 'postgres'),
        await loadDatabaseTls(files, 'postgres'));
      for (const bad of [encrypted, { ...files, keyRef: 'file:' + serverKeyFile },
        { ...files, caFile: pinFile }, { ...files, certFile: keyFile }]) {
        await assert.rejects(loadDatabaseTls(bad, 'postgres'), { code: 'DATABASE_TLS_INVALID' });
      }
      const combined = path.join(dir, 'client-with-root.pem');
      await writeFile(combined, Buffer.concat([await readFile(certFile), await readFile(caFile)]));
      await assert.rejects(loadDatabaseTls({ ...files, certFile: combined, caFile: fixture.otherCaFile }, 'oracle'),
        { code: 'DATABASE_TLS_INVALID' });
      const selfSigned = path.join(dir, 'self-signed.pem');
      await promisify(execFile)('openssl', ['x509', '-req', '-in', 'client.csr', '-signkey', keyFile, '-days', '1',
        '-extfile', 'client.ext', '-out', selfSigned], { cwd: dir });
      await assert.rejects(loadDatabaseTls({ ...files, certFile: selfSigned }, 'oracle'), { code: 'DATABASE_TLS_INVALID' });
      const link = path.join(dir, 'link');
      await symlink(keyFile, link);
      await assert.rejects(loadDatabaseTls({ ...files, keyRef: 'file:' + link }, 'postgres'), { code: 'SECRET_UNAVAILABLE' });
      await chmod(keyFile, 0o644);
      await assert.rejects(loadDatabaseTls(files, 'postgres'), { code: 'SECRET_UNAVAILABLE' });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
