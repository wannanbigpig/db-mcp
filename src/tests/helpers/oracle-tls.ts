import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createTlsFixture } from './tls.js';

const exec = promisify(execFile);
const jar = process.env.DB_MCP_ORACLE_PKI_JAR;
const orapki = process.env.DB_MCP_ORAPKI;
export const oracleTlsEnabled = Boolean(jar || orapki);
const listeners = [
  { name: 'SERVER', port: 2484, mutual: false },
  { name: 'MUTUAL', port: 2485, mutual: true },
];
export const oracleTlsPorts = oracleTlsEnabled ? listeners.flatMap(({ port }) => ['-p', '127.0.0.1::' + port]) : [];

async function createServerWallet(dir: string, fixture: Awaited<ReturnType<typeof createTlsFixture>>, clientCa: string) {
  const password = 'Test_' + randomUUID().replaceAll('-', '').slice(0, 20) + '_Z9';
  const wallet = join(dir, 'wallet');
  const bundle = join(dir, 'server.p12');
  await mkdir(wallet, { mode: 0o700 });
  const pki = (...args: string[]) => orapki
    ? exec(orapki, ['wallet', ...args], { timeout: 60_000 })
    : exec('java', ['-cp', jar!, 'oracle.security.pki.textui.OraclePKITextUI', 'wallet', ...args], { timeout: 60_000 });
  try {
    await exec('openssl', ['pkcs12', '-export', '-inkey', fixture.serverKeyFile, '-in', fixture.serverCertFile,
      '-certfile', fixture.caFile, '-out', bundle, '-passout', 'pass:' + password], { timeout: 30_000 });
    await pki('create', '-wallet', wallet, '-auto_login', '-pwd', password);
    await pki('import_pkcs12', '-wallet', wallet, '-pwd', password, '-pkcs12file', bundle, '-pkcs12pwd', password);
    await pki('add', '-wallet', wallet, '-pwd', password, '-trusted_cert', '-cert', clientCa);
  } catch {
    // execFile errors include the full command, including the disposable wallet password.
    throw new Error('Failed to create the isolated Oracle wallet. Check OpenSSL and DB_MCP_ORAPKI or DB_MCP_ORACLE_PKI_JAR.');
  }
  return join(wallet, 'cwallet.sso');
}

export async function setupOracleTls(dir: string, container: string, docker: (args: string[]) => Promise<string>) {
  const fixture = await createTlsFixture(join(dir, 'tls'));
  const separate = await createTlsFixture(join(dir, 'client'), 'client');
  const outsider = await createTlsFixture(join(dir, 'outsider'), 'outsider');
  const server = join(dir, 'tns');
  const target = '/tmp/mcp-tns';
  const home = await docker(['exec', container, 'printenv', 'ORACLE_HOME']);
  // Separate TNS_ADMIN directories let both policies coexist with the original TCP listener.
  // Copy only the server wallet and listener configuration into the container.
  await mkdir(server, { mode: 0o700 });
  await copyFile(await createServerWallet(dir, fixture, separate.caFile), join(server, 'cwallet.sso'));
  for (const { name, port, mutual } of listeners) {
    const config = join(server, name);
    await mkdir(config);
    const network = `WALLET_LOCATION=(SOURCE=(METHOD=FILE)(METHOD_DATA=(DIRECTORY=${target})))
SSL_CLIENT_AUTHENTICATION=${mutual ? 'TRUE' : 'FALSE'}
SSL_VERSION=1.2
DISABLE_OOB=ON
`;
    await writeFile(join(config, 'sqlnet.ora'), network);
    await writeFile(join(config, 'listener.ora'), network + `
MCP${name}=(DESCRIPTION_LIST=(DESCRIPTION=(ADDRESS=(PROTOCOL=IPC)(KEY=mcp${port}))(ADDRESS=(PROTOCOL=TCPS)(HOST=0.0.0.0)(PORT=${port}))))
SID_LIST_MCP${name}=(SID_LIST=(SID_DESC=(GLOBAL_DBNAME=FREEPDB1)(ORACLE_HOME=${home})(SID_NAME=FREE)(ENVS="TNS_ADMIN=${target}/${name}")))
`);
  }
  await docker(['cp', server, container + ':' + target]);
  await docker(['exec', '-u', '0', container, 'chown', '-R', 'oracle:oinstall', target]);
  for (const { name } of listeners) {
    await docker(['exec', '-e', 'TNS_ADMIN=' + target + '/' + name, container, 'lsnrctl', 'start', 'MCP' + name]);
  }
  const ports = await Promise.all(listeners.map(async ({ port }) =>
    Number((await docker(['port', container, String(port)])).split(':').at(-1))));
  const { caFile, certFile, keyFile, otherCaFile } = fixture;
  const tcps = { mode: 'verify_identity' };
  const mtls = { ...tcps, caFile, certFile, keyRef: 'file:' + keyFile };
  return { caFile, sources: [
    { id: 'tcps', port: ports[0], tls: tcps },
    { id: 'mutual', port: ports[1], tls: mtls },
    { id: 'separate', port: ports[1], tls: { ...mtls, certFile: separate.certFile, keyRef: 'file:' + separate.keyFile } },
    { id: 'missing', port: ports[1], tls: tcps },
    { id: 'untrusted', port: ports[1], tls: { ...mtls, caFile: otherCaFile } },
    { id: 'outsider', port: ports[1], tls: { ...mtls, certFile: outsider.certFile, keyRef: 'file:' + outsider.keyFile } },
  ] };
}
