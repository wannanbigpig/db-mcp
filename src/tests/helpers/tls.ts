import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Keep the signer and client key out of directories mounted into test containers.
// Each call uses a private, disposable directory supplied by the test.
export async function createTlsFixture(directory: string, identity?: 'outsider' | 'client') {
  const suffix = identity ? '-' + identity : '';
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const openssl = async (...args: string[]) => {
    await run('openssl', args, { cwd: directory, timeout: 30_000 });
  };
  for (const name of ['ca', 'other-ca']) {
    await openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-sha256',
      '-subj', '/CN=fixture-' + name + suffix, '-addext', 'basicConstraints=critical,CA:TRUE',
      '-keyout', name + '.key', '-out', name + '.pem');
    await chmod(join(directory, name + '.key'), 0o600);
  }
  for (const name of ['client', 'server']) {
    const server = name === 'server';
    await openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', server ? '/CN=localhost' : '/CN=reader' + suffix,
      '-keyout', name + '.key', '-out', name + '.csr');
    await chmod(join(directory, name + '.key'), 0o600);
    await writeFile(join(directory, name + '.ext'), [
      'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature,keyEncipherment',
      server ? 'extendedKeyUsage=serverAuth,clientAuth' : 'extendedKeyUsage=clientAuth',
      ...(server ? ['subjectAltName=DNS:localhost,IP:127.0.0.1'] : []),
    ].join('\n') + '\n');
    await openssl('x509', '-req', '-in', name + '.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
      '-set_serial', server ? '101' : identity ? '202' : '102', '-days', '2', '-sha256', '-extfile', name + '.ext', '-out', name + '.pem');
  }
  return { caFile: join(directory, 'ca.pem'), otherCaFile: join(directory, 'other-ca.pem'),
    certFile: join(directory, 'client.pem'), keyFile: join(directory, 'client.key'),
    serverCertFile: join(directory, 'server.pem'), serverKeyFile: join(directory, 'server.key') };
}

// The server only gets the two public roots. It can verify the separate client
// identity only when the driver actually sends the intermediate certificate.
export async function createMutualTlsFixture(directory: string) {
  const fixture = await createTlsFixture(directory);
  const openssl = (...args: string[]) => run('openssl', args, { cwd: directory, timeout: 30_000 });
  const clientCaFile = join(directory, 'client-ca.pem');
  await openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-sha256',
    '-subj', '/CN=client-root', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-keyout', 'client-ca.key', '-out', clientCaFile);
  await chmod(join(directory, 'client-ca.key'), 0o600);
  await writeFile(join(directory, 'issuer.ext'), 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n');
  for (const [name, subject, issuer, serial, ext] of [
    ['issuer', 'client-intermediate', 'client-ca', '301', 'issuer.ext'],
    ['reader', 'reader', 'issuer', '302', 'client.ext'],
  ]) {
    await openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + subject,
      '-keyout', name + '.key', '-out', name + '.csr');
    await chmod(join(directory, name + '.key'), 0o600);
    await openssl('x509', '-req', '-in', name + '.csr', '-CA', issuer + '.pem', '-CAkey', issuer + '.key',
      '-set_serial', serial, '-days', '2', '-sha256', '-extfile', ext, '-out', name + '.pem');
  }
  const trustFile = join(directory, 'trusted-roots.pem'), chainFile = join(directory, 'reader-chain.pem');
  await writeFile(trustFile, Buffer.concat([await readFile(fixture.caFile), await readFile(clientCaFile)]));
  await writeFile(chainFile, Buffer.concat([await readFile(join(directory, 'reader.pem')), await readFile(join(directory, 'issuer.pem'))]));
  await openssl('verify', '-purpose', 'sslclient', '-CAfile', clientCaFile, '-untrusted', 'issuer.pem', 'reader.pem');
  // Same client and key, issued for a different environment. Its root is
  // deliberately absent from the test server's trust file.
  const alternateCertFile = join(directory, 'alternate-client.pem');
  await openssl('x509', '-req', '-in', 'client.csr', '-CA', fixture.otherCaFile, '-CAkey', 'other-ca.key',
    '-set_serial', '401', '-days', '2', '-sha256', '-extfile', 'client.ext', '-out', alternateCertFile);
  await openssl('verify', '-purpose', 'sslclient', '-CAfile', fixture.otherCaFile, alternateCertFile);
  return { ...fixture, clientCaFile, trustFile, chainFile, chainKeyFile: join(directory, 'reader.key'), alternateCertFile };
}
