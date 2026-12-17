// 実行方法:
//   サーバ: node demos/composite/tcp_cli/node_tcp.js listen [port]
//   クライアント: node demos/composite/tcp_cli/node_tcp.js connect [port] [message...]
// 例: listen 5000 / connect 5000 hello world
// listen は行ごとに "echo: ..." を返す。connect は message を1行送り、
// 応答を表示する (message 省略時は標準入力の行を送り続ける)。
'use strict';

const net = require('node:net');
const readline = require('node:readline');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 5000;

function listen(port) {
  const server = net.createServer((socket) => {
    console.log(`connected from ${socket.remoteAddress}:${socket.remotePort}`);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        console.log(`recv: ${line}`);
        socket.write(`echo: ${line}\n`);
      }
    });
    socket.on('end', () => console.log('disconnected'));
    socket.on('error', (err) => console.log(`socket error: ${err.message}`));
  });
  server.listen(port, HOST, () => {
    console.log(`listening on ${HOST}:${port} (Ctrl+C to stop)`);
  });
}

async function connect(port, message) {
  const socket = net.createConnection(port, HOST);
  socket.setEncoding('utf8');
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const replies = readline.createInterface({ input: socket });
  const replyIter = replies[Symbol.asyncIterator]();

  async function sendLine(text) {
    socket.write(`${text}\n`);
    const { value, done } = await replyIter.next();
    console.log(`sent: ${text} / received: ${done ? '(closed)' : value}`);
    return !done;
  }

  if (message) {
    await sendLine(message);
  } else {
    const stdin = readline.createInterface({ input: process.stdin });
    for await (const line of stdin) {
      if (!(await sendLine(line))) break;
    }
  }
  socket.end();
  console.log('DEMO_OK tcp_cli connect');
}

async function main() {
  const [, , mode, portArg, ...rest] = process.argv;
  if (mode !== 'listen' && mode !== 'connect') {
    console.log('usage: node_tcp.js listen|connect [port] [message...]');
    process.exitCode = 2;
    return;
  }
  const port = portArg ? Number(portArg) : DEFAULT_PORT;
  if (mode === 'listen') listen(port);
  else await connect(port, rest.join(' '));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
