import { rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Keep removed/archived source modules out of subsequent release artifacts.
await rm(path.join(root, 'dist'), { recursive: true, force: true });
execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc')], { cwd: root, stdio: 'inherit' });
const { askpassProgram } = await import('../dist/runtime/ssh-askpass.js');
const helper = path.join(root, 'dist/runtime/ssh-askpass.sh');
await writeFile(helper, askpassProgram, { mode: 0o755, flag: 'wx' });
if (process.platform === 'darwin') {
  // Validate the newly generated executable before the first local tunnel.
  try { execFileSync(helper, ['--check'], { env: {}, stdio: 'ignore', timeout: 10000 }); }
  catch (error) {
    // On noexec volumes the runtime falls back to its private temporary copy.
    if (error.code !== 'EACCES') throw error;
  }
}
await import('./generate-config-schema.mjs');
