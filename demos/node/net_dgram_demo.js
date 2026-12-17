// 実行方法: node demos/node/net_dgram_demo.js
// net (TCP echo) と dgram (UDP echo) を 1 プロセス内で自己完結させる。
// code-static では 127.0.0.1 の localhost ソケットが使える。
'use strict';

const net = require('node:net');
const dgram = require('node:dgram');

function tcpEcho() {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.on('data', (data) => socket.write(`echo: ${data}`));
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const client = net.createConnection(port, '127.0.0.1', () => {
        client.write('hello tcp\n');
      });
      client.on('data', (data) => {
        client.end();
        server.close(() => resolve(data.toString()));
      });
      client.on('error', reject);
    });
  });
}

function udpEcho() {
  return new Promise((resolve, reject) => {
    const server = dgram.createSocket('udp4');
    const client = dgram.createSocket('udp4');
    const fail = (err) => {
      clearTimeout(timer);
      try { client.close(); } catch { /* already closed */ }
      try { server.close(); } catch { /* already closed */ }
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error('UDP echo timeout')), 5000);
    server.on('error', fail);
    client.on('error', fail);
    server.on('message', (msg, rinfo) => {
      server.send(`echo: ${msg}`, rinfo.port, rinfo.address);
    });
    client.on('message', (msg) => {
      clearTimeout(timer);
      client.close();
      server.close(() => resolve(msg.toString()));
    });
    server.bind(0, '127.0.0.1', () => {
      const { port } = server.address();
      client.send('hello udp', port, '127.0.0.1', (err) => {
        if (err) fail(err);
      });
    });
  });
}

async function main() {
  const tcpReply = await tcpEcho();
  console.log(`TCP received: ${tcpReply.trim()}`);
  const udpReply = await udpEcho();
  console.log(`UDP received: ${udpReply.trim()}`);
  if (tcpReply !== 'echo: hello tcp\n' || udpReply !== 'echo: hello udp') {
    throw new Error(`unexpected replies: ${JSON.stringify({ tcpReply, udpReply })}`);
  }
  console.log('DEMO_OK node net + dgram');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
