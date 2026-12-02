// Build dist/ (manifest, browser main.js, Node backend.cjs, styles.css), the layout LearnHarness loads from
// <data>/plugins/aleph-bridge/dist. Same guards as the official plugins: never build through a link or over plugin data.
import { build } from 'esbuild';
import { copyFile, lstat, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, 'dist');
try {
  if ((await lstat(out)).isSymbolicLink()) throw new Error('Refusing to build into a linked directory.');
  try {
    await lstat(path.join(out, 'data'));
    throw new Error('Refusing to build over plugin data.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await Promise.all([
  build({ entryPoints: [path.join(root, 'src/main.js')], outfile: path.join(out, 'main.js'), bundle: true, format: 'esm', platform: 'browser', target: 'es2022' }),
  build({ entryPoints: [path.join(root, 'src/backend.cjs')], outfile: path.join(out, 'backend.cjs'), bundle: true, format: 'cjs', platform: 'node', target: 'node22' }),
  copyFile(path.join(root, 'manifest.json'), path.join(out, 'manifest.json')),
  copyFile(path.join(root, 'src/styles.css'), path.join(out, 'styles.css')),
]);
console.log(`Built ${out}`);
