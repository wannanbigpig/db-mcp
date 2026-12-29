import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { resolveSecret } from '../config/secrets.js';
import type { SourceConfig } from '../config/v2.js';
import { selectionFingerprint } from './config-reload.js';
import type { SourceRegistry } from './sources.js';

// Only the confirmed source is resumable. Write approvals and pending forms
// belong to the live Dispatcher, even when the Codex thread is resumed.
export class ConversationSelection {
  private readonly directory = path.join(homedir(), '.db-mcp-selections');
  private readonly file: string;

  constructor(filename: string, threadId: string) {
    const key = createHash('sha256').update(JSON.stringify([path.resolve(filename), threadId])).digest('hex');
    this.file = path.join(this.directory, key);
  }

  private async privateDirectory() {
    const info = await lstat(this.directory);
    return info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o077);
  }

  async restore(registry: SourceRegistry) {
    try {
      if (!await this.privateDirectory()) return;
      // Reuse the bounded, owner-only file reader (no symlinks).
      const { id, fingerprint } = JSON.parse(await resolveSecret('file:' + this.file));
      if (typeof id !== 'string' || typeof fingerprint !== 'string') return;
      const { config, revoked } = registry.get(id);
      if (fingerprint === await selectionFingerprint(config) && !revoked.aborted) return { id: config.id, revoked };
    } catch { /* Missing or unreadable state requires a fresh selection. */ }
  }

  async save(source: SourceConfig) {
    if (!process.getuid) return;
    const temporary = this.file + '.' + randomUUID();
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      if (!await this.privateDirectory()) return;
      const data = JSON.stringify({ id: source.id, fingerprint: await selectionFingerprint(source) });
      await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
      await rename(temporary, this.file);
    } catch {
      await unlink(temporary).catch(() => {});
    }
  }
}
