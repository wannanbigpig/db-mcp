import { SafeError } from './errors.js';
import type { WritePlan } from './write-policy.js';

// Only track targets referenced by live previews or commits. A delete and
// re-insert can reuse version zero, even when both were approved separately.
type Identity = { users: number; generation: number; changing: number; replacing: number };

function targetKey(plan: WritePlan) {
  if (plan.engine === 'clickhouse' || plan.engine === 'elasticsearch') return;
  const key = plan.engine === 'redis' ? null : Object.keys(plan.key).sort().map(name => {
    const value = plan.key[name];
    if (plan.engine !== 'mongodb') return [name, String(value)];
    return [name, typeof value === 'object' && value ? { $oid: String(Reflect.get(value, '$oid')).toLowerCase() } : value];
  });
  return JSON.stringify([plan.sourceId, plan.engine, plan.database, 'schema' in plan && plan.schema, plan.target, key]);
}

export class WriteIdentities {
  private readonly live = new Map<string, Identity>();

  track(plan: WritePlan) {
    const key = targetKey(plan);
    if (!key) return;
    const current = this.live.get(key) ?? { users: 0, generation: 0, changing: 0, replacing: 0 };
    const { generation } = current;
    current.users++;
    this.live.set(key, current);
    const creates = plan.action === 'insert' || plan.action === 'create';
    let active: 'changing' | 'replacing' | undefined;
    const check = () => {
      if (!creates && (current.generation !== generation || current.changing)) throw new SafeError('VERSION_CONFLICT');
    };
    return {
      check,
      sent() {
        check();
        if (creates || plan.action === 'delete') {
          // Redis uses a separate socket for each command. Keep a delete/create
          // from overtaking a replace, even if it would restore the same value/TTL.
          if (current.replacing) throw new SafeError('VERSION_CONFLICT');
          current.changing++;
          active = 'changing';
        } else if (plan.action === 'replace') {
          current.replacing++;
          active = 'replacing';
        }
      },
      settle(changed: boolean) {
        if (!active) return;
        current[active]--;
        if (changed && active === 'changing') current.generation++;
        active = undefined;
      },
      release: () => {
        if (!--current.users) this.live.delete(key);
      },
    };
  }
}
