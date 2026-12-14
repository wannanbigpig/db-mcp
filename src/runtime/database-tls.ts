import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import { resolveSecret } from '../config/secrets.js';
import type { SourceConfig } from '../config/v2.js';
import { SafeError } from './errors.js';

export type TlsMaterial = { ca?: Buffer; cert?: Buffer; key?: Buffer };
type NetworkSource = Exclude<SourceConfig, { engine: 'sqlite' }>;

export async function readCAFile(filename: string): Promise<Buffer> {
  try {
    // Open without waiting for a FIFO writer, then inspect the opened file. CA bundles
    // may use symlinks, but the file they resolve to must be regular and bounded.
    const handle = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 1024 * 1024) throw new Error();
      const contents = Buffer.allocUnsafe(info.size + 1);
      let total = 0;
      while (total < contents.length) {
        const { bytesRead } = await handle.read(contents, total, contents.length - total, null);
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (total !== info.size) throw new Error();
      return contents.subarray(0, total);
    } finally { await handle.close(); }
  } catch { throw new SafeError('INVALID_CONFIG'); }
}

// X509Certificate reads just the first PEM object. Check every block, including
// the last one, while allowing comments and bag attributes between certificates.
function certificates(contents: Buffer, allowTrusted = false): X509Certificate[] {
  if (contents.includes('PRIVATE KEY-----')) throw new Error();
  const result: X509Certificate[] = [];
  let block: string[] | undefined;
  for (const raw of contents.toString('utf8').split('\n')) {
    const line = raw.trimEnd();
    if (line.startsWith('-----BEGIN ')) {
      const supported = line === '-----BEGIN CERTIFICATE-----' || line === '-----BEGIN X509 CERTIFICATE-----' ||
        (allowTrusted && line === '-----BEGIN TRUSTED CERTIFICATE-----');
      if (block || !supported) throw new Error();
      block = [line];
    } else if (line.startsWith('-----END ')) {
      if (!block || line !== block[0].replace('BEGIN', 'END')) throw new Error();
      block.push(line);
      result.push(new X509Certificate(block.join('\n')));
      block = undefined;
    } else if (block) block.push(line);
  }
  if (block || !result.length) throw new Error();
  return result;
}

function signs(issuer: X509Certificate, child: X509Certificate): boolean {
  return issuer.ca && child.checkIssued(issuer) && child.verify(issuer.publicKey);
}

// Oracle Thin passes one wallet as both the client chain and the trust store.
function oracleCertificates(chain: X509Certificate[], authorities: X509Certificate[]) {
  // checkIssued also considers keyCertSign, which a self-signed client leaf can lack.
  const selfSigned = (cert: X509Certificate) => cert.subject === cert.issuer && cert.verify(cert.publicKey);
  if (!authorities.length || chain[0].ca || chain.some(selfSigned)) throw new Error();
  const child = chain[chain.length - 1];
  // The server and client may use different CAs. If the wallet does contain
  // the final issuer's name, at least one of its keys must verify the signature.
  // During key rotation the bundle can contain several CAs with that name.
  const candidates = authorities.filter(issuer => issuer.subject === child.issuer);
  if (candidates.length && !candidates.some(issuer => signs(issuer, child))) throw new Error();
  // Thin passes the same PEM to Node as both cert and ca. The OpenSSL -trustout
  // label keeps server CAs in the trust store without appending them as extra
  // certificates in the client chain. It leaves the signed DER unchanged.
  const trust = authorities.map(issuer =>
    issuer.toString().replaceAll(' CERTIFICATE-----', ' TRUSTED CERTIFICATE-----'));
  return { cert: Buffer.from(chain.join('\n')), ca: Buffer.from(trust.join('\n')) };
}

// Resolve once per source snapshot, before creating any database or SSH transport.
// --check uses the same path. Pass decrypted PKCS#8 bytes only to the driver.
export async function loadDatabaseTls(tls: NetworkSource['tls'], engine: NetworkSource['engine']): Promise<TlsMaterial> {
  if (tls.mode === 'disabled') return {};
  const ca = tls.caFile ? await readCAFile(tls.caFile) : undefined;
  try {
    const authorities = ca ? certificates(ca, engine !== 'oracle') : [];
    if (!tls.certFile || !tls.keyRef) {
      if (tls.certFile || tls.keyRef || tls.passphraseRef) throw new SafeError('INVALID_CONFIG');
      return ca ? { ca } : {};
    }
    const cert = await readCAFile(tls.certFile);
    const chain = certificates(cert);
    // With separate driver options caFile authenticates the server. Only the
    // issuers actually supplied in the client chain must sign the preceding cert.
    for (let i = 1; i < chain.length; i++) {
      if (!signs(chain[i], chain[i - 1])) throw new Error();
    }
    const pem = await resolveSecret(tls.keyRef);
    const passphrase = tls.passphraseRef ? await resolveSecret(tls.passphraseRef) : undefined;
    const privateKey = createPrivateKey({ key: pem, format: 'pem', passphrase });
    if (!chain[0].checkPrivateKey(privateKey)) throw new Error();
    const key = Buffer.from(privateKey.export({ format: 'pem', type: 'pkcs8' }));
    const options = engine === 'oracle' ? { ...oracleCertificates(chain, authorities), key } : { ...(ca && { ca }), cert, key };
    createSecureContext(options);
    return options;
  } catch (error) {
    if (error instanceof SafeError) throw error;
    // Do not propagate OpenSSL messages or input values via status, audit or stderr.
    throw new SafeError('DATABASE_TLS_INVALID');
  }
}
