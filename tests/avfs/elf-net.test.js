// ELF (blink) AF_INET のテスト。
// gcc -static の実 ELF を ProcessManager 経由で起動し、blink C 層の
// ホスト委譲（hostnet.c → setNetHandler → NetClient）から SAB
// localhost SocketRegistry へ接続する。Node / Python とのプロセス間
// TCP echo・UDP 送受信、ECONNREFUSED 等のエラー、nonblocking
// connect、poll/select/epoll、MSG_PEEK/WAITALL/TRUNC、SO_RCVTIMEO、
// client bind の localPort を実測する。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync
} from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { ProcessManager } from '../../src/avfs/process/manager.js'
import { AsyncVFS } from '../../src/avfs/vfs/core.js'
import { MemoryBackend } from '../../src/avfs/vfs/backend-memory.js'
import { VfsDaemon } from '../../src/avfs/vfs/daemon.js'
import { AsyncFsClient } from '../../src/avfs/vfs/clients.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const blinkDist = join(root, 'public/blink-fork/index.mjs')
const scratch = join(root, '.scratch/elf-net')
mkdirSync(join(scratch, 'tmp'), { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const ELF_NET = String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <arpa/inet.h>

static struct sockaddr_in addr127(int port) {
  struct sockaddr_in a;
  memset(&a, 0, sizeof(a));
  a.sin_family = AF_INET;
  a.sin_port = htons(port);
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return a;
}

static int sock_port(int fd) {
  struct sockaddr_in a;
  socklen_t len = sizeof(a);
  if (getsockname(fd, (struct sockaddr *)&a, &len) < 0) return -1;
  return ntohs(a.sin_port);
}

static int peer_port(int fd) {
  struct sockaddr_in a;
  socklen_t len = sizeof(a);
  if (getpeername(fd, (struct sockaddr *)&a, &len) < 0) return -1;
  return ntohs(a.sin_port);
}

static int send_all(int fd, const char *buf, int n) {
  int done = 0;
  while (done < n) {
    ssize_t w = send(fd, buf + done, n - done, 0);
    if (w < 0) return -1;
    done += w;
  }
  return done;
}

static int mode_server(void) {
  int srv = socket(AF_INET, SOCK_STREAM, 0);
  if (srv < 0) { printf("socket errno=%d\n", errno); return 1; }
  int one = 1;
  setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
  struct sockaddr_in a = addr127(0);
  if (bind(srv, (struct sockaddr *)&a, sizeof(a)) < 0) {
    printf("bind errno=%d\n", errno); return 1;
  }
  if (listen(srv, 4) < 0) { printf("listen errno=%d\n", errno); return 1; }
  printf("PORT %d\n", sock_port(srv));
  fflush(stdout);
  struct sockaddr_in pa;
  socklen_t plen = sizeof(pa);
  int conn = accept(srv, (struct sockaddr *)&pa, &plen);
  if (conn < 0) { printf("accept errno=%d\n", errno); return 1; }
  printf("accepted peer=%d name=%d\n", peer_port(conn), sock_port(conn));
  fflush(stdout);
  char buf[65536];
  long total = 0;
  for (;;) {
    ssize_t n = recv(conn, buf, sizeof(buf), 0);
    if (n < 0) { printf("recv errno=%d\n", errno); return 1; }
    if (n == 0) break;
    total += n;
    if (send_all(conn, buf, n) < 0) {
      printf("send errno=%d\n", errno); return 1;
    }
  }
  printf("echoed %ld\n", total);
  close(conn);
  close(srv);
  printf("server-done\n");
  return 0;
}

static int mode_client(int port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) { printf("socket errno=%d\n", errno); return 1; }
  struct sockaddr_in a = addr127(port);
  if (connect(fd, (struct sockaddr *)&a, sizeof(a)) < 0) {
    printf("connect errno=%d\n", errno); return 1;
  }
  printf("connected name=%d peer=%d\n", sock_port(fd), peer_port(fd));
  const char *msg = "hello-from-elf";
  if (send_all(fd, msg, strlen(msg)) < 0) {
    printf("send errno=%d\n", errno); return 1;
  }
  shutdown(fd, SHUT_WR);
  char buf[1024];
  int total = 0;
  for (;;) {
    ssize_t n = recv(fd, buf + total, sizeof(buf) - 1 - total, 0);
    if (n < 0) { printf("recv errno=%d\n", errno); return 1; }
    if (n == 0) break;
    total += n;
  }
  buf[total] = 0;
  printf("recv %s\n", buf);
  close(fd);
  printf("client-done\n");
  return 0;
}

static int mode_udp_echo(void) {
  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in a = addr127(0);
  if (bind(fd, (struct sockaddr *)&a, sizeof(a)) < 0) {
    printf("bind errno=%d\n", errno); return 1;
  }
  printf("UDP-PORT %d\n", sock_port(fd));
  fflush(stdout);
  char buf[2048];
  struct sockaddr_in pa;
  socklen_t plen = sizeof(pa);
  ssize_t n = recvfrom(fd, buf, sizeof(buf) - 1, 0,
                       (struct sockaddr *)&pa, &plen);
  if (n < 0) { printf("recvfrom errno=%d\n", errno); return 1; }
  buf[n] = 0;
  printf("udp-recv %s from=%d\n", buf, ntohs(pa.sin_port));
  char reply[2100];
  int rlen = snprintf(reply, sizeof(reply), "reply:%s", buf);
  if (sendto(fd, reply, rlen, 0, (struct sockaddr *)&pa, plen) < 0) {
    printf("sendto errno=%d\n", errno); return 1;
  }
  close(fd);
  printf("udp-echo-done\n");
  return 0;
}

static int mode_udp_client(int port) {
  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in a = addr127(port);
  const char *msg = "udp-from-elf";
  if (sendto(fd, msg, strlen(msg), 0, (struct sockaddr *)&a, sizeof(a)) < 0) {
    printf("sendto errno=%d\n", errno); return 1;
  }
  char buf[2048];
  struct sockaddr_in pa;
  socklen_t plen = sizeof(pa);
  ssize_t n = recvfrom(fd, buf, sizeof(buf) - 1, 0,
                       (struct sockaddr *)&pa, &plen);
  if (n < 0) { printf("recvfrom errno=%d\n", errno); return 1; }
  buf[n] = 0;
  printf("udp-recv %s from=%d name=%d\n", buf, ntohs(pa.sin_port),
         sock_port(fd));
  close(fd);
  printf("udp-client-done\n");
  return 0;
}

static int mode_checks(void) {
  /* ECONNREFUSED (blocking) */
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in a = addr127(59998);
  errno = 0;
  int rc = connect(fd, (struct sockaddr *)&a, sizeof(a));
  printf("refused rc=%d errno=%d expected=%d\n", rc, errno, ECONNREFUSED);
  close(fd);

  /* nonblocking connect to refused: EINPROGRESS, poll POLLERR|POLLOUT,
   * SO_ERROR reports ECONNREFUSED once */
  fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
  errno = 0;
  rc = connect(fd, (struct sockaddr *)&a, sizeof(a));
  printf("nb-refused rc=%d errno=%d expected=%d\n", rc, errno, EINPROGRESS);
  struct pollfd pfd = { .fd = fd, .events = POLLOUT };
  int prc = poll(&pfd, 1, 1000);
  int soerr = 0;
  socklen_t olen = sizeof(soerr);
  getsockopt(fd, SOL_SOCKET, SO_ERROR, &soerr, &olen);
  int soerr2 = -1;
  olen = sizeof(soerr2);
  getsockopt(fd, SOL_SOCKET, SO_ERROR, &soerr2, &olen);
  printf("nb-refused poll=%d revents=%x so_error=%d so_error2=%d\n",
         prc, pfd.revents, soerr, soerr2);
  close(fd);

  /* non-localhost: EADDRNOTAVAIL */
  fd = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in remote;
  memset(&remote, 0, sizeof(remote));
  remote.sin_family = AF_INET;
  remote.sin_port = htons(80);
  inet_pton(AF_INET, "192.168.1.1", &remote.sin_addr);
  errno = 0;
  rc = connect(fd, (struct sockaddr *)&remote, sizeof(remote));
  printf("remote rc=%d errno=%d expected=%d\n", rc, errno, EADDRNOTAVAIL);
  close(fd);

  /* UDP self: bind ephemeral, duplicate bind EADDRINUSE, sendto self,
   * poll/select/epoll readiness, FIONREAD, MSG_PEEK, MSG_TRUNC */
  int udp = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in any = addr127(0);
  bind(udp, (struct sockaddr *)&any, sizeof(any));
  int uport = sock_port(udp);
  printf("udp-bound port=%d\n", uport);
  int dup = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in da = addr127(uport);
  errno = 0;
  rc = bind(dup, (struct sockaddr *)&da, sizeof(da));
  printf("udp-dup-bind rc=%d errno=%d expected=%d\n", rc, errno, EADDRINUSE);
  close(dup);
  const char *payload = "0123456789abcdef";
  sendto(udp, payload, 16, 0, (struct sockaddr *)&da, sizeof(da));
  pfd.fd = udp; pfd.events = POLLIN; pfd.revents = 0;
  prc = poll(&pfd, 1, 1000);
  fd_set rfds;
  FD_ZERO(&rfds);
  FD_SET(udp, &rfds);
  struct timeval tv = { 1, 0 };
  int src = select(udp + 1, &rfds, NULL, NULL, &tv);
  int ep = epoll_create1(EPOLL_CLOEXEC);
  struct epoll_event ev = { .events = EPOLLIN | EPOLLET, .data.u64 = 42 };
  epoll_ctl(ep, EPOLL_CTL_ADD, udp, &ev);
  struct epoll_event evs[4];
  int erc = epoll_wait(ep, evs, 4, 1000);
  int avail = -1;
  ioctl(udp, FIONREAD, &avail);
  printf("udp-ready poll=%d/%x select=%d/%d epoll=%d/%x/%llu fionread=%d\n",
         prc, pfd.revents, src, FD_ISSET(udp, &rfds) ? 1 : 0,
         erc, erc > 0 ? evs[0].events : 0,
         erc > 0 ? (unsigned long long)evs[0].data.u64 : 0ULL, avail);
  char buf[64];
  ssize_t n = recv(udp, buf, sizeof(buf), MSG_PEEK);
  buf[n] = 0;
  printf("udp-peek %zd %s\n", n, buf);
  n = recv(udp, buf, 4, MSG_TRUNC);
  printf("udp-trunc %zd\n", n);
  /* SO_RCVTIMEO: empty recv times out with EAGAIN */
  struct timeval rto = { 0, 200000 };
  setsockopt(udp, SOL_SOCKET, SO_RCVTIMEO, &rto, sizeof(rto));
  struct timeval rto2 = { 0, 0 };
  olen = sizeof(rto2);
  getsockopt(udp, SOL_SOCKET, SO_RCVTIMEO, &rto2, &olen);
  errno = 0;
  n = recv(udp, buf, sizeof(buf), 0);
  printf("udp-rcvtimeo n=%zd errno=%d expected=%d get=%ld.%06ld\n",
         n, errno, EAGAIN, (long)rto2.tv_sec, (long)rto2.tv_usec);
  close(ep);
  close(udp);

  /* TCP self: listen ephemeral, duplicate listen EADDRINUSE,
   * client bind localPort, nonblocking connect success,
   * accept, MSG_WAITALL, shutdown EOF, SO_ACCEPTCONN, TCP_NODELAY */
  int srv = socket(AF_INET, SOCK_STREAM, 0);
  bind(srv, (struct sockaddr *)&any, sizeof(any));
  listen(srv, 4);
  int sport = sock_port(srv);
  int acc = 0;
  olen = sizeof(acc);
  getsockopt(srv, SOL_SOCKET, SO_ACCEPTCONN, &acc, &olen);
  int dup2 = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in sa = addr127(sport);
  bind(dup2, (struct sockaddr *)&sa, sizeof(sa));
  errno = 0;
  rc = listen(dup2, 1);
  printf("tcp-listen port=%d acceptconn=%d dup-listen rc=%d errno=%d "
         "expected=%d\n", sport, acc, rc, errno, EADDRINUSE);
  close(dup2);

  int cli = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in ca = addr127(0);
  /* reserve a concrete client port via a UDP socket first */
  int probe = socket(AF_INET, SOCK_DGRAM, 0);
  bind(probe, (struct sockaddr *)&ca, sizeof(ca));
  int cport = sock_port(probe);
  close(probe);
  ca = addr127(cport);
  bind(cli, (struct sockaddr *)&ca, sizeof(ca));
  int flags = fcntl(cli, F_GETFL, 0);
  fcntl(cli, F_SETFL, flags | O_NONBLOCK);
  errno = 0;
  rc = connect(cli, (struct sockaddr *)&sa, sizeof(sa));
  printf("nb-connect rc=%d errno=%d expected=%d\n", rc, errno, EINPROGRESS);
  pfd.fd = cli; pfd.events = POLLOUT; pfd.revents = 0;
  prc = poll(&pfd, 1, 1000);
  soerr = -1; olen = sizeof(soerr);
  getsockopt(cli, SOL_SOCKET, SO_ERROR, &soerr, &olen);
  int one = 1;
  setsockopt(cli, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
  int nodelay = 0; olen = sizeof(nodelay);
  getsockopt(cli, IPPROTO_TCP, TCP_NODELAY, &nodelay, &olen);
  printf("nb-connect poll=%d revents=%x so_error=%d nodelay=%d name=%d\n",
         prc, pfd.revents, soerr, nodelay, sock_port(cli));
  int conn = accept(srv, NULL, NULL);
  printf("accepted peer=%d expected=%d\n", peer_port(conn), cport);
  send_all(cli, "waitall-data", 12);
  char wbuf[32];
  n = recv(conn, wbuf, 12, MSG_WAITALL);
  wbuf[n] = 0;
  printf("waitall %zd %s\n", n, wbuf);
  shutdown(cli, SHUT_WR);
  n = recv(conn, wbuf, sizeof(wbuf), 0);
  printf("eof %zd\n", n);
  close(conn);
  close(cli);
  close(srv);
  printf("checks-done\n");
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  if (strcmp(argv[1], "server") == 0) return mode_server();
  if (strcmp(argv[1], "client") == 0) return mode_client(atoi(argv[2]));
  if (strcmp(argv[1], "udp-echo") == 0) return mode_udp_echo();
  if (strcmp(argv[1], "udp-client") == 0) return mode_udp_client(atoi(argv[2]));
  if (strcmp(argv[1], "checks") == 0) return mode_checks();
  return 2;
}
`

function compileElf(source) {
  const dir = mkdtempSync(join(scratch, 'tmp/elf-'))
  const src = join(dir, 'main.c')
  const out = join(dir, 'main.elf')
  writeFileSync(src, source)
  execFileSync('gcc', ['-static', '-O1', '-o', out, src],
    { stdio: 'pipe', env: { ...process.env, TMPDIR: join(scratch, 'tmp') } })
  return readFileSync(out)
}

async function makeManager() {
  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const rootSession = vfs.createSession()
  for (const dir of ['/home', '/home/user', '/tmp', '/mnt']) {
    await vfs.mkdir(rootSession, dir)
  }
  const daemon = new VfsDaemon(vfs)
  const detach = new Map()
  const daemonPort = {
    postMessage(msg) {
      if (msg.type === 'attach') {
        const detachers = []
        if (msg.sab != null) detachers.push(daemon.attachSyncChannel(msg.sab))
        if (msg.port != null) detachers.push(daemon.attachPort(msg.port))
        if (msg.sab != null) detach.set(msg.sab, detachers)
      } else if (msg.type === 'detach') {
        for (const fn of detach.get(msg.sab) ?? []) fn()
        detach.delete(msg.sab)
      }
    }
  }
  const channel = new MessageChannel()
  daemonPort.postMessage({ type: 'attach', port: channel.port2 })
  const fs = new AsyncFsClient(channel.port1, '/')
  channel.port1.unref?.()
  channel.port2.unref?.()
  const manager = new ProcessManager({
    daemonPort,
    fsAsync: fs,
    workerUrls: {
      node: 'node.worker.js', python: 'python.worker.js', elf: 'elf.worker.js'
    },
    warmPool: {},
    workerFactory: (url) => {
      const worker = new Worker(`
        import { parentPort } from 'node:worker_threads'
        globalThis.self = {
          addEventListener: (type, fn) =>
            parentPort.on('message', (data) => fn({ data })),
          postMessage: (msg) => parentPort.postMessage(msg)
        }
        await import('file://${join(root, 'src/avfs/workers', url)}')
      `, { eval: true, type: 'module' })
      return {
        addEventListener: (type, fn) => {
          if (type === 'message') worker.on('message', (data) => fn({ data }))
          else if (type === 'error') worker.on('error', fn)
        },
        removeEventListener: () => {},
        postMessage: (msg, transfer) => worker.postMessage(msg, transfer),
        terminate: () => worker.terminate()
      }
    }
  })
  return { manager, fs }
}

async function spawnGuest(manager, spec) {
  let out = ''
  let err = ''
  const proc = await manager.spawn({
    cwd: '/home/user',
    onStdout: (d) => { out += typeof d === 'string' ? d : new TextDecoder().decode(d) },
    onStderr: (d) => { err += typeof d === 'string' ? d : new TextDecoder().decode(d) },
    ...spec
  })
  return { proc, out: () => out, err: () => err }
}

const spawnElf = (manager, elfBytes, argv) => spawnGuest(manager, {
  runtime: 'elf', argv, elfBytes,
  options: { elfModuleUrl: `file://${blinkDist}` }
})
const spawnNode = (manager, code) =>
  spawnGuest(manager, { runtime: 'node', code })

async function waitExit(guest, label, timeoutMs = 60000) {
  let timer
  try {
    const result = await Promise.race([
      guest.proc.exit,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(
          `${label} timeout\nstdout:\n${guest.out()}\nstderr:\n${guest.err()}`)),
        timeoutMs)
      })
    ])
    assert.equal(result.code, 0,
      `${label} exit\nstdout:\n${guest.out()}\nstderr:\n${guest.err()}`)
    return result
  } catch (e) {
    guest.proc.kill()
    throw e
  } finally {
    clearTimeout(timer)
  }
}

async function waitForOutput(guest, pattern, label, timeoutMs = 60000) {
  const start = Date.now()
  for (;;) {
    const match = guest.out().match(pattern)
    if (match) return match
    if (Date.now() - start > timeoutMs) {
      guest.proc.kill()
      throw new Error(
        `${label}: ${pattern} not seen\nstdout:\n${guest.out()}\n` +
        `stderr:\n${guest.err()}`)
    }
    await sleep(20)
  }
}

const blinkHasNet = existsSync(blinkDist) &&
  readFileSync(blinkDist, 'utf8').includes('setNetHandler')
const skip = !blinkHasNet && 'blink dist に setNetHandler が無い'

test('ELF AF_INET: TCP server + Node client echo（半閉じ含む）',
  { skip, timeout: 180000 }, async () => {
    const { manager } = await makeManager()
    const elf = compileElf(ELF_NET)
    const server = await spawnElf(manager, elf, ['net', 'server'])
    const port = Number(
      (await waitForOutput(server, /PORT (\d+)/, 'elf server'))[1])
    const client = await spawnNode(manager, `
      const net = require('net')
      const payload = 'x'.repeat(200000)
      const sock = net.connect(${port}, '127.0.0.1', () => {
        console.log('node-connected', sock.localPort, sock.remotePort)
        sock.end(payload)
      })
      let received = ''
      sock.setEncoding('utf8')
      sock.on('data', (d) => { received += d })
      sock.on('end', () => {
        console.log('node-echo-ok', received === payload, received.length)
      })
      sock.on('error', (e) => { console.log('node-error', e.code); process.exit(1) })
    `)
    await waitExit(client, 'node client')
    await waitExit(server, 'elf server')
    assert.match(client.out(), /node-echo-ok true 200000/)
    assert.match(server.out(), /accepted peer=\d+ name=\d+/)
    assert.match(server.out(), /echoed 200000/)
    assert.match(server.out(), /server-done/)
  })

test('ELF AF_INET: Node TCP server + ELF client',
  { skip, timeout: 180000 }, async () => {
    const { manager } = await makeManager()
    const elf = compileElf(ELF_NET)
    const server = await spawnNode(manager, `
      const net = require('net')
      const srv = net.createServer((sock) => {
        console.log('node-accepted', sock.remotePort, sock.localPort)
        sock.on('data', (d) => sock.write(d))
        sock.on('end', () => { sock.end(); srv.close() })
      })
      srv.listen(0, '127.0.0.1', () =>
        console.log('PORT', srv.address().port))
    `)
    const port = Number(
      (await waitForOutput(server, /PORT (\d+)/, 'node server'))[1])
    const client = await spawnElf(manager, elf, ['net', 'client', String(port)])
    await waitExit(client, 'elf client')
    await waitExit(server, 'node server')
    assert.match(client.out(), /connected name=\d+ peer=\d+/)
    assert.match(client.out(), /recv hello-from-elf/)
    assert.match(client.out(), /client-done/)
    assert.match(server.out(), /node-accepted \d+ \d+/)
  })

test('ELF AF_INET: UDP echo + Node dgram / Node UDP server + ELF client',
  { skip, timeout: 180000 }, async () => {
    const { manager } = await makeManager()
    const elf = compileElf(ELF_NET)
    const echo = await spawnElf(manager, elf, ['net', 'udp-echo'])
    const port = Number(
      (await waitForOutput(echo, /UDP-PORT (\d+)/, 'elf udp echo'))[1])
    const client = await spawnNode(manager, `
      const dgram = require('dgram')
      const sock = dgram.createSocket('udp4')
      sock.on('message', (msg, rinfo) => {
        console.log('node-udp-recv', msg.toString(), rinfo.port)
        sock.close()
      })
      sock.send('hello-udp', ${port}, '127.0.0.1')
    `)
    await waitExit(client, 'node udp client')
    await waitExit(echo, 'elf udp echo')
    assert.match(client.out(), /node-udp-recv reply:hello-udp \d+/)
    assert.match(echo.out(), /udp-recv hello-udp from=\d+/)

    const server = await spawnNode(manager, `
      const dgram = require('dgram')
      const sock = dgram.createSocket('udp4')
      sock.on('message', (msg, rinfo) => {
        console.log('node-udp-server-recv', msg.toString(), rinfo.port)
        sock.send('reply:' + msg.toString(), rinfo.port, rinfo.address,
          () => sock.close())
      })
      sock.bind(0, '127.0.0.1', () =>
        console.log('UDP-PORT', sock.address().port))
    `)
    const sport = Number(
      (await waitForOutput(server, /UDP-PORT (\d+)/, 'node udp server'))[1])
    const uclient = await spawnElf(
      manager, elf, ['net', 'udp-client', String(sport)])
    await waitExit(uclient, 'elf udp client')
    await waitExit(server, 'node udp server')
    assert.match(uclient.out(), /udp-recv reply:udp-from-elf from=\d+ name=\d+/)
    assert.match(server.out(), /node-udp-server-recv udp-from-elf \d+/)
  })

test('ELF AF_INET: エラー・nonblocking・poll/select/epoll・peek/trunc/timeout',
  { skip, timeout: 180000 }, async () => {
    const { manager } = await makeManager()
    const elf = compileElf(ELF_NET)
    const checks = await spawnElf(manager, elf, ['net', 'checks'])
    await waitExit(checks, 'elf checks')
    const out = checks.out()
    assert.match(out, /refused rc=-1 errno=111 expected=111/)
    assert.match(out, /nb-refused rc=-1 errno=115 expected=115/)
    assert.match(out, /nb-refused poll=1 revents=[0-9a-f]+ so_error=111 so_error2=0/)
    assert.match(out, /remote rc=-1 errno=99 expected=99/)
    assert.match(out, /udp-dup-bind rc=-1 errno=98 expected=98/)
    assert.match(out, /udp-ready poll=1\/1 select=1\/1 epoll=1\/1\/42 fionread=16/)
    assert.match(out, /udp-peek 16 0123456789abcdef/)
    assert.match(out, /udp-trunc 16/)
    assert.match(out, /udp-rcvtimeo n=-1 errno=11 expected=11 get=0\.200000/)
    assert.match(out, /tcp-listen port=\d+ acceptconn=1 dup-listen rc=-1 errno=98 expected=98/)
    assert.match(out, /nb-connect rc=-1 errno=115 expected=115/)
    assert.match(out, /nb-connect poll=1 revents=4 so_error=0 nodelay=1 name=\d+/)
    assert.match(out, /accepted peer=(\d+) expected=\1/)
    assert.match(out, /waitall 12 waitall-data/)
    assert.match(out, /eof 0/)
    assert.match(out, /checks-done/)
  })

const PYODIDE_DIR = new URL('../../browser-ide-qa-assets/pyodide/', import.meta.url)
const hasPyodide = existsSync(new URL('pyodide.mjs', PYODIDE_DIR))

test('ELF AF_INET: Python client とのプロセス間 TCP echo',
  { skip: skip || 'python worker requires Vite (.ts/?raw imports); browser QA',
    timeout: 300000 }, async () => {
    const { manager } = await makeManager()
    const elf = compileElf(ELF_NET)
    const server = await spawnElf(manager, elf, ['net', 'server'])
    const port = Number(
      (await waitForOutput(server, /PORT (\d+)/, 'elf server'))[1])
    const shimDir = join(root, 'src/avfs/display/python-shim')
    const shimSources = {}
    for (const name of ['_avfs_threading.py', 'threading.py', '_thread.py',
      'queue.py', 'socket.py']) {
      shimSources[name] = readFileSync(join(shimDir, name), 'utf8')
    }
    const client = await spawnGuest(manager, {
      runtime: 'python',
      code: `
import socket
sock = socket.create_connection(("127.0.0.1", ${port}), timeout=10)
payload = b"python-to-elf" * 1000
sock.sendall(payload)
sock.shutdown(socket.SHUT_WR)
received = b""
while True:
    data = sock.recv(65536)
    if not data:
        break
    received += data
print("py-echo-ok", received == payload, len(received), flush=True)
sock.close()
`,
      options: {
        pyodideUrl: new URL('pyodide.mjs', PYODIDE_DIR).href,
        pyodideIndexURL: fileURLToPath(PYODIDE_DIR),
        shimSources
      }
    })
    await waitExit(client, 'python client', 240000)
    await waitExit(server, 'elf server')
    assert.match(client.out(), /py-echo-ok True 13000/)
    assert.match(server.out(), /echoed 13000/)
  })
