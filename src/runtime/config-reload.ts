import { lstat, stat } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { loadV2Config, type V2Config } from '../config/v2.js';
import type { SourceRegistry } from './sources.js';

async function signature(filename: string): Promise<string> {
  const link = await lstat(filename, { bigint: true });
  const file = link.isSymbolicLink() ? await stat(filename, { bigint: true }) : link;
  const identity = (item: typeof file) => [item.dev, item.ino, item.size, item.mtimeNs, item.ctimeNs].join(':');
  return file === link ? identity(file) : identity(link) + '/' + identity(file);
}

export class ConfigReload {
  private lastSignature?: string;
  private pending?: Promise<void>;
  private current: V2Config;
  error?: 'INVALID_CONFIG' | 'RESTART_REQUIRED';

  constructor(private readonly filename: string, private readonly registry: SourceRegistry) {
    this.current = registry.config;
  }

  refresh(): Promise<void> {
    this.pending ??= this.apply().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async apply(): Promise<void> {
    let observed: string | undefined;
    try {
      observed = await signature(this.filename);
      if (observed === this.lastSignature) return;
      const candidate = await loadV2Config(this.filename);
      if (observed !== await signature(this.filename)) return;

      const previous = new Map(this.current.sources.map(source => [source.id, source]));
      const next = new Map(candidate.sources.map(source => [source.id, source]));
      const additions = candidate.sources.filter(source => !previous.has(source.id));
      if (!isDeepStrictEqual(candidate.instance, this.current.instance) ||
          [...previous].some(([id, source]) => !isDeepStrictEqual(next.get(id), source)) ||
          additions.some(source => source.writes)) {
        this.error = 'RESTART_REQUIRED';
      } else {
        this.registry.addReadOnlySources(additions);
        this.current = candidate;
        this.error = undefined;
      }
    } catch {
      this.error = 'INVALID_CONFIG';
    }
    this.lastSignature = observed;
  }
}
