// 実行方法:
//   1) 先にハブを起動: python demos/composite/udp_gui/python_udp_tk.py
//   2) node demos/composite/udp_gui/node_udp_http.js
// UDP で 127.0.0.1:40000 へ定期 ping し、受信ログを http ページに表示する。
// ページ: http://127.0.0.1:3000/ (Ctrl+C で終了)
'use strict';

const dgram = require('node:dgram');
const http = require('node:http');

const HUB_HOST = '127.0.0.1';
const HUB_PORT = 40000;
const HTTP_PORT = 3000;
const MAX_LOG = 100;

const logs = [];
function log(line) {
  const entry = `${new Date().toISOString()} ${line}`;
  logs.push(entry);
  if (logs.length > MAX_LOG) logs.shift();
  console.log(entry);
}

const udp = dgram.createSocket('udp4');
udp.on('message', (msg, rinfo) => {
  log(`recv from ${rinfo.address}:${rinfo.port}: ${msg.toString().trim()}`);
});
udp.on('error', (err) => log(`udp error: ${err.message}`));

let seq = 0;
function ping() {
  seq += 1;
  const text = `ping ${seq} from node`;
  udp.send(text, HUB_PORT, HUB_HOST, (err) => {
    if (err) log(`send error: ${err.message}`);
    else log(`sent to ${HUB_HOST}:${HUB_PORT}: ${text}`);
  });
}

const server = http.createServer((req, res) => {
  const escaped = logs
    .map((line) => line.replace(/&/g, '&amp;').replace(/</g, '&lt;'))
    .join('\n');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(
    '<!doctype html><meta charset="utf-8"><title>UDP log</title>'
    + '<meta http-equiv="refresh" content="2">'
    + `<h1>UDP ping log (hub ${HUB_HOST}:${HUB_PORT})</h1>`
    + `<pre>${escaped || '(no log yet)'}</pre>`,
  );
});

server.listen(HTTP_PORT, '127.0.0.1', () => {
  log(`http log page: http://127.0.0.1:${HTTP_PORT}/`);
  ping();
  setInterval(ping, 2000);
});
