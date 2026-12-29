// Makes the packages that a product installs, one file for each. Run after `npm run build`.
//
//   npm run packages -- [folder]
//
// Without a folder, they go to dist/. What is in vendor/ goes with them, because it is not on npm.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = resolve(process.env.INIT_CWD ?? root, process.argv[2] ?? resolve(root, 'dist'));
mkdirSync(out, { recursive: true });
const vendor = join(root, 'vendor');
for (const file of readdirSync(vendor)) copyFileSync(join(vendor, file), join(out, file));
const { status } = spawnSync(
  'npm',
  ['pack', '--workspaces', '--silent', '--pack-destination', out],
  { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' },
);
process.exit(status ?? 1);
