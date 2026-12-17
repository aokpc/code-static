// 実行方法: node demos/node/http_demo.js
// http 疑似サーバを立て、自分で fetch して応答を確認して終了する。
// code-static では 127.0.0.1 の localhost ソケットが使える。
'use strict';

const http = require('node:http');

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

async function main() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url, message: 'hello http' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/demo`;
  console.log(`server listening: ${url}`);

  let status;
  let body;
  try {
    // まず fetch で自己確認する。環境により localhost fetch が
    // 通らない場合は http.get にフォールバックする。
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    status = res.status;
    body = await res.text();
  } catch (err) {
    console.log(`fetch failed (${err.message}); falling back to http.get`);
    ({ status, body } = await httpGet(url));
  }
  console.log(`GET /demo -> ${status} ${body}`);
  await new Promise((resolve) => server.close(resolve));

  const data = JSON.parse(body);
  if (status !== 200 || data.ok !== true || data.path !== '/demo') {
    throw new Error(`unexpected response: ${status} ${body}`);
  }
  console.log('DEMO_OK node http');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
