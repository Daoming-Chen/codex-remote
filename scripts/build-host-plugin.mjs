import { execFileSync } from 'node:child_process';
import { mkdirSync, copyFileSync, unlinkSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const vendorRoot = resolve(root, 'vendor/ds-harness-remote');
const pluginDir = resolve(vendorRoot, 'packages/plugin');
const outDir = resolve(root, 'dist');
const outFile = resolve(outDir, 'ds-harness-remote-codex-remote.tgz');

const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

execFileSync(pnpm, ['--filter', './packages/**', '-r', 'build'], {
  cwd: vendorRoot,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

execFileSync(process.execPath, ['scripts/verify-dsh-plugin.mjs'], {
  cwd: vendorRoot,
  stdio: 'inherit',
});

mkdirSync(outDir, { recursive: true });
const packedName = execFileSync(npm, ['pack', '--ignore-scripts', '--pack-destination', outDir], {
  cwd: pluginDir,
  encoding: 'utf8',
  shell: process.platform === 'win32',
}).trim().split(/\r?\n/).pop();

if (!packedName) throw new Error('npm pack did not output a tarball name');
const packedPath = resolve(outDir, packedName);
if (existsSync(outFile)) unlinkSync(outFile);
copyFileSync(packedPath, outFile);
console.log('Built host plugin tarball:', outFile);
