// Node.jsサンプル（CommonJS）
// 実行: node main.js hello world
const fs = require('node:fs');
const path = require('node:path');

function fib(n) {
  return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

console.log(`fib(10) = ${fib(10)}`);
console.log(`argv: ${JSON.stringify(process.argv.slice(2))}`);
console.log(`cwd: ${process.cwd()}`);

// ファイルの書き込みと読み戻し（実行中でもエクスプローラへ反映されます）
const outPath = path.join(__dirname, 'node-out.txt');
fs.writeFileSync(outPath, `fib(10) = ${fib(10)}\n`);
console.log(`wrote ${path.basename(outPath)}: ${fs.readFileSync(outPath, 'utf8').trim()}`);

setTimeout(() => {
  console.log('timer: 100ms経過');
}, 100);
