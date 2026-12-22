import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const editorBundle = path.join(
  root,
  'packages',
  'node_modules',
  '@node-red',
  'editor-client',
  'public',
  'red',
  'red.min.js',
);

if (!existsSync(editorBundle)) {
  execFileSync(process.execPath, [path.join(root, 'scripts', 'build')], {
    cwd: root,
    stdio: 'inherit',
  });
}
