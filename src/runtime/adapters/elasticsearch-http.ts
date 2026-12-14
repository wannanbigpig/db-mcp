import type { TlsMaterial } from '../database-tls.js';
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { SafeError } from '../errors.js';
import type { TunnelEndpoint } from '../ssh-tunnel.js';
import { check, type EngineSource } from './shared.js';

export type ElasticOptions = TlsMaterial & { password: string; endpoint?: TunnelEndpoint };
export type Json = Record<string, unknown>;
export function object(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SafeError('SOURCE_UNAVAILABLE');
  return value as Json;
}
export function records(value: unknown): Json[] {
  if (!Array.isArray(value)) throw new SafeError('SOURCE_UNAVAILABLE');
  return value.map(object);
}

// V8 exposes the original JSON token on supported Node versions. Retain a string if
// re-serializing the JS number would change its decimal value or lose integer precision.
function exactNumber(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== 'number') return value;
  const token = context?.source;
  if (!token) throw new SafeError('SOURCE_UNAVAILABLE');
  if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) return token;
  if (String(value) === token) return value;
  const decimal = (text: string) => {
    const [mantissa, exponent] = text.replace(/^-/, '').split(/[eE]/);
    const [whole, fraction = ''] = mantissa.split('.');
    const digits = (whole + fraction).replace(/^0+/, '');
    let end = digits.length;
    while (digits[end - 1] === '0') end--;
    return digits ? digits.slice(0, end) + 'e' + (Number(exponent ?? 0) + digits.length - fraction.length) : '0';
  };
  return decimal(String(value)) === decimal(token) ? value : token;
}

export class ElasticHttp {
  private readonly agent: HttpAgent | HttpsAgent;
  private readonly authorization: string;
  private readonly secure: boolean;
  private readonly endpoint: { host: string; port: number };
  private readonly lifetime = new AbortController();
  private readonly maxBytes: number;

  constructor(private readonly source: EngineSource<'elasticsearch'>, options: ElasticOptions) {
    this.authorization = 'Basic ' + Buffer.from(source.username + ':' + options.password).toString('base64');
    this.secure = source.tls.mode === 'verify_identity';
    this.endpoint = options.endpoint ?? source;
    const pool = { keepAlive: true, maxSockets: source.budgets.maxConnections };
    this.agent = this.secure ? new HttpsAgent({ ...pool, ca: options.ca, cert: options.cert, key: options.key, minVersion: 'TLSv1.2', rejectUnauthorized: true,
      ...(isIP(source.host) ? {} : { servername: source.host }),
      checkServerIdentity: (_hostname, certificate) => checkServerIdentity(source.host, certificate),
    }) : new HttpAgent(pool);
    // Metadata endpoints have no server-side page size. Bound their raw response
    // (and all other responses) independently of the MCP envelope and per-row limits.
    this.maxBytes = Math.max(1024 * 1024, source.budgets.maxResponseBytes + source.budgets.maxItemBytes);
  }

  close(): void {
    this.lifetime.abort();
    this.agent.destroy();
  }

  async send(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, signal: AbortSignal, body?: Json) {
    check(signal);
    if (this.lifetime.signal.aborted) throw new SafeError('SERVER_CLOSED');
    const transport = this.secure ? httpsRequest : httpRequest;
    const payload = body && Buffer.from(JSON.stringify(body));
    const { host, port } = this.endpoint;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      // Connect to the tunnel when configured, but address and verify the original host.
      const hostname = isIP(this.source.host) === 6 ? '[' + this.source.host + ']' : this.source.host;
      const request = transport({ host, port, agent: this.agent, method, path,
        signal: AbortSignal.any([signal, this.lifetime.signal]),
        headers: { Authorization: this.authorization, Host: hostname + ':' + this.source.port, Accept: 'application/json',
          ...(payload && { 'Content-Type': 'application/json', 'Content-Length': payload.length }) },
      }, resolve);
      request.once('error', reject);
      request.end(payload);
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > this.maxBytes) throw new SafeError('BUDGET_EXCEEDED', { reason: 'response_too_large' });
      chunks.push(chunk);
    }
    // Elasticsearch omits X-Elastic-Product when the security layer rejects a
    // request before the target handler. Require it on successful responses.
    if (response.statusCode! < 400 && response.headers['x-elastic-product'] !== 'Elasticsearch') {
      throw new SafeError('SOURCE_UNAVAILABLE');
    }
    const data = object(JSON.parse(Buffer.concat(chunks, size).toString('utf8'), exactNumber));
    return { status: response.statusCode!, data };
  }

  async query(path: string, signal: AbortSignal, body?: Json, allowMissing = false): Promise<Json> {
    const { status, data } = await this.send(body ? 'POST' : 'GET', path, signal, body);
    if (status === 401) throw new SafeError('DATABASE_AUTH_FAILED');
    if (status === 408 || data.timed_out) throw new SafeError('REQUEST_CANCELLED', { reason: 'query_timeout' });
    if (allowMissing && status === 404 && data.found === false) return data;
    if (status !== 200) throw new SafeError('SOURCE_UNAVAILABLE', { reason: 'query_rejected' });
    return data;
  }
}
