// 実行方法: node demos/node/child_process_demo.js
// child_process: execFile で子 Node を実行し、spawn で標準入出力を流す。
'use strict';

const { execFile, spawn } = require('node:child_process');

function runExecFile() {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['-e', "console.log('hello from execFile child'); console.log(6 * 7)"],
      { timeout: 30000 },
      (err, stdout, stderr) => {
        if (err) {
          err.message += `\nstderr: ${stderr}`;
          reject(err);
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

function runSpawn() {
  return new Promise((resolve, reject) => {
    // stdin を大文字化して stdout へ返す子プロセス。
    const child = spawn(
      process.execPath,
      ['-e', "process.stdin.on('data', (d) => process.stdout.write(d.toString().toUpperCase()))"],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`spawn child exited with ${code}`));
      else resolve(out);
    });
    child.stdin.end('hello spawn\n');
  });
}

async function main() {
  const execOut = await runExecFile();
  console.log(`execFile stdout:\n${execOut.trimEnd()}`);
  const spawnOut = await runSpawn();
  console.log(`spawn stdout: ${spawnOut.trim()}`);
  if (!execOut.includes('hello from execFile child') || !execOut.includes('42')) {
    throw new Error(`unexpected execFile output: ${execOut}`);
  }
  if (spawnOut !== 'HELLO SPAWN\n') {
    throw new Error(`unexpected spawn output: ${JSON.stringify(spawnOut)}`);
  }
  console.log('DEMO_OK node child_process');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
