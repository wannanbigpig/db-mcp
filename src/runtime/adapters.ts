import { loadDatabaseTls } from './database-tls.js';
import { createConnection } from 'node:net';
import { sourceConnectionLimit, type SourceConfig, type V2Config } from '../config/v2.js';
import { resolveSecret } from '../config/secrets.js';
import { collectTlsSecretEnv, type AdapterFactory, type ReadAdapter, type SqliteFile } from './sources.js';
import { SafeError } from './errors.js';
import { SshTunnel, SshReadAdapter, sshCredentials, type TunnelEndpoint } from './ssh-tunnel.js';
import { LocalSshTunnel } from './local-ssh-tunnel.js';
import { MysqlReadAdapter } from './adapters/mysql.js';
import { RedisReadAdapter } from './adapters/redis.js';
import { MongoReadAdapter, validateMongoTarget, validateMongoURI } from './adapters/mongodb.js';

// Stable adapter entry point. Engine modules own their client and read/write lifecycle.
export { MysqlReadAdapter, RedisReadAdapter, MongoReadAdapter, validateMongoURI };

export { readCAFile } from './database-tls.js';

async function prepareAdapter(source: SourceConfig, config: V2Config, tlsSecretEnv?: ReadonlySet<string>,
  sqliteFile?: SqliteFile): Promise<() => ReadAdapter> {
  if (source.engine === 'sqlite') {
    const { SqliteReadAdapter } = await import('./adapters/sqlite.js');
    // A reconnect must check the file first opened by this source, even after
    // the previous adapter was retired for idleness or connection capacity.
    const file = sqliteFile ?? {};
    return () => new SqliteReadAdapter(source, file);
  }
  const tls = await loadDatabaseTls(source.tls, source.engine);
  const secret = source.engine === 'mongodb' ?
    source.connectionString ?? await resolveSecret(source.connectionStringRef!) :
    source.password ?? await resolveSecret(source.passwordRef!);
  const mongoTarget = source.engine === 'mongodb' ? validateMongoTarget(secret, source, config) : undefined;
  type Build = (endpoint?: TunnelEndpoint) => ReadAdapter;
  // Load only the selected driver's dependencies at first use, including on --check.
  const driver = async (): Promise<Build> => {
    if (source.engine === 'mysql' || source.engine === 'mariadb') return endpoint => new MysqlReadAdapter(source, {
      host: source.host, port: source.port, user: source.username, password: secret, database: source.database,
      ...(endpoint ? { stream: () => createConnection(endpoint) } : {}),
      connectTimeout: source.budgets.connectTimeoutMs, multipleStatements: false, enableKeepAlive: true,
      // JSON decimals can exceed JS number precision even with supportBigNumbers.
      // Keep their original text, including the distinction between numbers and strings.
      supportBigNumbers: true, bigNumberStrings: true, jsonStrings: true, dateStrings: true, maxPreparedStatements: 16,
      ...(source.tls.mode === 'verify_identity' ? { ssl: { ...tls, rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' } } : {}),
    });
    if (source.engine === 'elasticsearch') {
      const { ElasticsearchReadAdapter } = await import('./adapters/elasticsearch.js');
      return endpoint => new ElasticsearchReadAdapter(source, { password: secret, ...tls, endpoint });
    }
    if (source.engine === 'postgres') {
      const { PostgresReadAdapter } = await import('./adapters/postgres.js');
      return endpoint => new PostgresReadAdapter(source, { password: secret, ...tls, endpoint });
    }
    if (source.engine === 'oracle') {
      const { OracleReadAdapter } = await import('./adapters/oracle.js');
      return endpoint => new OracleReadAdapter(source, { password: secret, ...tls, endpoint });
    }
    if (source.engine === 'clickhouse') {
      const { ClickHouseReadAdapter } = await import('./adapters/clickhouse.js');
      return endpoint => new ClickHouseReadAdapter(source, { password: secret, ...tls, endpoint });
    }
    if (source.engine === 'redis') return endpoint => new RedisReadAdapter(source, secret, tls, endpoint);
    return endpoint => new MongoReadAdapter(source, secret, tls, endpoint ? { endpoint, target: mongoTarget! } : undefined);
  };
  const build = await driver();
  const ssh = source.ssh;
  if (!ssh) return build;
  const target = source.engine === 'mongodb' ? mongoTarget! : { host: source.host, port: source.port };
  const limits = [source.budgets.connectTimeoutMs, sourceConnectionLimit(source)] as const;
  if (!('hostKeySha256' in ssh)) {
    if (process.platform === 'win32') throw new SafeError('INVALID_CONFIG');
    const { passwordRef } = ssh;
    const password = passwordRef ? await resolveSecret(passwordRef) : undefined;
    if (password && /[\r\n]/.test(password)) throw new SafeError('SECRET_UNAVAILABLE');
    // Keep the registry's live set so cached adapters see names added on reload.
    const options = { password, passwordRef, tlsSecretEnv: tlsSecretEnv ?? collectTlsSecretEnv(config.sources) };
    return () => new SshReadAdapter(new LocalSshTunnel(ssh.host, target, ...limits, options), build);
  }
  const credentials = await sshCredentials(ssh);
  return () => new SshReadAdapter(new SshTunnel(ssh, target, credentials, ...limits), build);
}

export async function createReadAdapter(source: SourceConfig, config: V2Config, tlsSecretEnv?: ReadonlySet<string>,
  sqliteFile?: SqliteFile): Promise<ReadAdapter> {
  return (await prepareAdapter(source, config, tlsSecretEnv, sqliteFile))();
}

// One factory per running service. A reconnect replaces transports and drivers
// while preserving the first-use snapshot of target, credentials and trust roots.
export function createAdapterFactory(): AdapterFactory {
  const prepared = new WeakMap<SourceConfig, Promise<() => ReadAdapter>>();
  return async (source, config, tlsSecretEnv, sqliteFile) => {
    let build = prepared.get(source);
    if (!build) {
      build = prepareAdapter(source, config, tlsSecretEnv, sqliteFile);
      prepared.set(source, build);
    }
    return (await build)();
  };
}
