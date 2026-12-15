// Node.jsサンプル（ESM）
// 実行: node main.mjs
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
console.log(`import.meta.url: ${import.meta.url}`);

// top-level awaitでpackage.jsonがあれば読む（無ければ案内を表示）
try {
  const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  console.log(`package.json name: ${pkg.name ?? '(未設定)'}`);
} catch {
  console.log('package.jsonはまだありません。npm install lodash で作られます');
}
