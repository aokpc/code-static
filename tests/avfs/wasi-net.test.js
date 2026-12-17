// C/WASI guest スタブ（src/guest/socket.{h,c}）+ avfs_net 拡張のテスト。
// 実 WASI（ホスト clang + socket.c スタブ）を ProcessManager 経由で
// 2 プロセス起動し、SAB localhost TCP echo / UDP 送受信 /
// ECONNREFUSED を実測する。加えてモック NetClient で avfs_net /
// sock_* / poll_oneoff / fd_fdstat_get の意味論を単体検証する。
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
import { createWasiImports, ERRNO } from '../../src/avfs/runtimes/wasi.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
// sysroot はリポジトリ外（async-vfs-runtime 本体の probe 資産）。
// 無い環境では実コンパイル系テストを skip する。
const sysroot = join(root, '../async-vfs-runtime/forks/clang/probe/sysroot')
const scratch = join(root, '.scratch/wasi-net')
mkdirSync(join(scratch, 'tmp'), { recursive: true })

const NET_C = String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/stat.h>
#include "socket.h"

static struct sockaddr_in loopback_addr(int port) {
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons((unsigned short)port);
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return addr;
}

static int send_all(int fd, const char *data, size_t len) {
  size_t done = 0;
  while (done < len) {
    ssize_t n = send(fd, data + done, len - done, 0);
    if (n < 0) return -1;
    done += (size_t)n;
  }
  return 0;
}

static int tcp_server(int port) {
  int listener = socket(AF_INET, SOCK_STREAM, 0);
  if (listener < 0) { printf("socket fail errno=%d\n", errno); return 1; }
  int one = 1;
  if (setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one)) < 0) {
    printf("setsockopt fail errno=%d\n", errno); return 1;
  }
  struct sockaddr_in addr = loopback_addr(port);
  if (bind(listener, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    printf("bind fail errno=%d\n", errno); return 1;
  }
  if (listen(listener, 4) < 0) {
    printf("listen fail errno=%d\n", errno); return 1;
  }
  struct sockaddr_in bound;
  socklen_t bound_len = sizeof(bound);
  if (getsockname(listener, (struct sockaddr *)&bound, &bound_len) < 0) {
    printf("getsockname fail errno=%d\n", errno); return 1;
  }
  printf("listening port=%d\n", ntohs(bound.sin_port));
  fflush(stdout);

  struct pollfd pfd = {listener, POLLIN, 0};
  int ready = poll(&pfd, 1, 10000);
  printf("poll ready=%d revents=%d\n", ready, pfd.revents);
  fflush(stdout);
  if (ready <= 0 || !(pfd.revents & POLLIN)) return 1;

  struct sockaddr_in peer;
  socklen_t peer_len = sizeof(peer);
  memset(&peer, 0, sizeof(peer));
  int conn = accept(listener, (struct sockaddr *)&peer, &peer_len);
  if (conn < 0) { printf("accept fail errno=%d\n", errno); return 1; }
  printf("accepted addr-family=%d addr-port=%d\n",
         peer.sin_family, ntohs(peer.sin_port));
  struct sockaddr_in remote;
  socklen_t remote_len = sizeof(remote);
  if (getpeername(conn, (struct sockaddr *)&remote, &remote_len) < 0) {
    printf("getpeername fail errno=%d\n", errno); return 1;
  }
  printf("peer port=%d addr=%s\n", ntohs(remote.sin_port),
         inet_ntoa(remote.sin_addr));
  fflush(stdout);

  char buf[256];
  int total = 0;
  for (;;) {
    ssize_t n = recv(conn, buf, sizeof(buf), 0);
    if (n < 0) { printf("recv fail errno=%d\n", errno); return 1; }
    if (n == 0) break;
    total += (int)n;
    if (send_all(conn, buf, (size_t)n) < 0) {
      printf("send fail errno=%d\n", errno); return 1;
    }
  }
  printf("server done total=%d\n", total);
  close(conn);
  close(listener);
  return total == 9 ? 0 : 1;
}

static int tcp_client(int port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) { printf("socket fail errno=%d\n", errno); return 1; }
  struct sockaddr_in addr = loopback_addr(port);
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    printf("connect fail errno=%d\n", errno); return 1;
  }
  struct sockaddr_in local;
  socklen_t local_len = sizeof(local);
  getsockname(fd, (struct sockaddr *)&local, &local_len);
  struct sockaddr_in remote;
  socklen_t remote_len = sizeof(remote);
  getpeername(fd, (struct sockaddr *)&remote, &remote_len);
  printf("connected local=%d peer=%d\n",
         ntohs(local.sin_port), ntohs(remote.sin_port));
  fflush(stdout);
  if (write(fd, "hello ", 6) != 6) { printf("write fail\n"); return 1; }
  if (send_all(fd, "tcp", 3) < 0) { printf("send fail\n"); return 1; }
  if (shutdown(fd, SHUT_WR) < 0) {
    printf("shutdown fail errno=%d\n", errno); return 1;
  }
  struct pollfd pfd = {fd, POLLIN, 0};
  int ready = poll(&pfd, 1, 10000);
  printf("client poll ready=%d revents=%d\n", ready, pfd.revents);
  if (ready <= 0) return 1;
  char buf[256];
  int total = 0;
  for (;;) {
    ssize_t n = read(fd, buf + total, sizeof(buf) - 1 - total);
    if (n < 0) { printf("read fail errno=%d\n", errno); return 1; }
    if (n == 0) break;
    total += (int)n;
  }
  buf[total] = 0;
  printf("client got:%s\n", buf);
  close(fd);
  return strcmp(buf, "hello tcp") == 0 ? 0 : 1;
}

static int udp_server(int port) {
  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  if (fd < 0) { printf("socket fail errno=%d\n", errno); return 1; }
  struct sockaddr_in addr = loopback_addr(port);
  if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    printf("bind fail errno=%d\n", errno); return 1;
  }
  printf("udp-listening port=%d\n", port);
  fflush(stdout);
  for (int i = 0; i < 2; i++) {
    char buf[256];
    struct sockaddr_in from;
    socklen_t from_len = sizeof(from);
    ssize_t n = recvfrom(fd, buf, sizeof(buf) - 1, 0,
                         (struct sockaddr *)&from, &from_len);
    if (n < 0) { printf("recvfrom fail errno=%d\n", errno); return 1; }
    buf[n] = 0;
    printf("udp recv:%s from=%d\n", buf, ntohs(from.sin_port));
    fflush(stdout);
    char reply[300];
    int reply_len = snprintf(reply, sizeof(reply), "pong:%s", buf);
    if (sendto(fd, reply, (size_t)reply_len, 0,
               (struct sockaddr *)&from, from_len) != reply_len) {
      printf("sendto fail errno=%d\n", errno); return 1;
    }
  }
  printf("udp server done\n");
  close(fd);
  return 0;
}

static int udp_client(int port) {
  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  if (fd < 0) { printf("socket fail errno=%d\n", errno); return 1; }
  struct sockaddr_in addr = loopback_addr(port);
  char buf[256];
  struct sockaddr_in from;
  socklen_t from_len = sizeof(from);
  if (sendto(fd, "ping1", 5, 0, (struct sockaddr *)&addr, sizeof(addr)) != 5) {
    printf("sendto fail errno=%d\n", errno); return 1;
  }
  ssize_t n = recvfrom(fd, buf, sizeof(buf) - 1, 0,
                       (struct sockaddr *)&from, &from_len);
  if (n < 0) { printf("recvfrom fail errno=%d\n", errno); return 1; }
  buf[n] = 0;
  printf("udp got:%s from=%d\n", buf, ntohs(from.sin_port));
  if (strcmp(buf, "pong:ping1") != 0) return 1;
  /* connect 済み UDP: send / recv */
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    printf("connect fail errno=%d\n", errno); return 1;
  }
  if (send(fd, "ping2", 5, 0) != 5) {
    printf("send fail errno=%d\n", errno); return 1;
  }
  n = recv(fd, buf, sizeof(buf) - 1, 0);
  if (n < 0) { printf("recv fail errno=%d\n", errno); return 1; }
  buf[n] = 0;
  printf("udp got2:%s\n", buf);
  close(fd);
  return strcmp(buf, "pong:ping2") == 0 ? 0 : 1;
}

static int refused(int port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) { printf("socket fail errno=%d\n", errno); return 1; }
  struct sockaddr_in addr = loopback_addr(port);
  int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
  int saved = errno;
  printf("refused rc=%d errno=%d expected=%d\n", rc, saved, ECONNREFUSED);
  close(fd);
  return rc < 0 && saved == ECONNREFUSED ? 0 : 1;
}

static int misc(void) {
  int failures = 0;
  printf("available=%d\n", avfs_net_available());
  if (!avfs_net_available()) failures++;

  /* inet 系（libc 実体） */
  if (inet_addr("127.0.0.1") != htonl(INADDR_LOOPBACK)) failures++;
  struct in_addr parsed;
  if (!inet_aton("127.0.0.1", &parsed) ||
      parsed.s_addr != htonl(INADDR_LOOPBACK)) failures++;
  if (ntohs(htons(19301)) != 19301) failures++;
  char text[INET_ADDRSTRLEN];
  if (!inet_ntop(AF_INET, &parsed, text, sizeof(text)) ||
      strcmp(text, "127.0.0.1") != 0) failures++;
  printf("inet ok text=%s\n", text);

  /* UDP bind 重複は EADDRINUSE */
  int udp = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in addr = loopback_addr(19303);
  if (bind(udp, (struct sockaddr *)&addr, sizeof(addr)) < 0) failures++;
  int udp2 = socket(AF_INET, SOCK_DGRAM, 0);
  errno = 0;
  int rc = bind(udp2, (struct sockaddr *)&addr, sizeof(addr));
  int saved = errno;
  printf("dup-bind rc=%d errno=%d expected=%d\n", rc, saved, EADDRINUSE);
  if (rc >= 0 || saved != EADDRINUSE) failures++;
  close(udp2);

  /* SO_RCVTIMEO で recv が EAGAIN */
  struct timeval tv = {0, 50000};
  if (setsockopt(udp, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) < 0) {
    printf("rcvtimeo setsockopt errno=%d\n", errno); failures++;
  }
  char buf[64];
  errno = 0;
  ssize_t n = recv(udp, buf, sizeof(buf), 0);
  saved = errno;
  printf("rcvtimeo n=%d errno=%d expected=%d\n", (int)n, saved, EAGAIN);
  if (n >= 0 || saved != EAGAIN) failures++;
  struct timeval zero = {0, 0};
  setsockopt(udp, SOL_SOCKET, SO_RCVTIMEO, &zero, sizeof(zero));

  /* MSG_PEEK: 自分宛 UDP を覗いてから読む */
  if (sendto(udp, "peekme", 6, 0, (struct sockaddr *)&addr, sizeof(addr)) != 6) {
    printf("self sendto errno=%d\n", errno); failures++;
  }
  n = recv(udp, buf, sizeof(buf) - 1, MSG_PEEK);
  buf[n > 0 ? n : 0] = 0;
  printf("peek:%s\n", buf);
  if (n != 6 || strcmp(buf, "peekme") != 0) failures++;
  n = recv(udp, buf, sizeof(buf) - 1, 0);
  buf[n > 0 ? n : 0] = 0;
  printf("after-peek:%s\n", buf);
  if (n != 6 || strcmp(buf, "peekme") != 0) failures++;

  /* 非ループバック宛は EADDRNOTAVAIL */
  struct sockaddr_in outside = loopback_addr(19303);
  outside.sin_addr.s_addr = inet_addr("8.8.8.8");
  errno = 0;
  rc = (int)sendto(udp, "x", 1, 0, (struct sockaddr *)&outside, sizeof(outside));
  saved = errno;
  printf("outside rc=%d errno=%d expected=%d\n", rc, saved, EADDRNOTAVAIL);
  if (rc >= 0 || saved != EADDRNOTAVAIL) failures++;

  /* 大きすぎるデータグラムは EMSGSIZE */
  static char big[70000];
  errno = 0;
  rc = (int)sendto(udp, big, sizeof(big), 0,
                   (struct sockaddr *)&addr, sizeof(addr));
  saved = errno;
  printf("big rc=%d errno=%d expected=%d\n", rc, saved, EMSGSIZE);
  if (rc >= 0 || saved != EMSGSIZE) failures++;
  close(udp);

  /* 非ブロッキング listener: accept は EAGAIN、poll はタイムアウト */
  int listener = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
  struct sockaddr_in laddr = loopback_addr(19304);
  if (bind(listener, (struct sockaddr *)&laddr, sizeof(laddr)) < 0) failures++;
  if (listen(listener, 4) < 0) failures++;
  errno = 0;
  int conn = accept(listener, NULL, NULL);
  saved = errno;
  printf("nonblock-accept conn=%d errno=%d expected=%d\n",
         conn, saved, EAGAIN);
  if (conn >= 0 || saved != EAGAIN) failures++;
  struct pollfd pfd = {listener, POLLIN, 0};
  int ready = poll(&pfd, 1, 10);
  printf("poll-timeout ready=%d\n", ready);
  if (ready != 0) failures++;

  /* getsockopt SO_TYPE（libc 実体、fd_fdstat_get 経由） */
  int type = 0;
  socklen_t type_len = sizeof(type);
  if (getsockopt(listener, SOL_SOCKET, SO_TYPE, &type, &type_len) < 0) {
    printf("getsockopt errno=%d\n", errno); failures++;
  }
  printf("so-type=%d expected=%d\n", type, SOCK_STREAM);
  if (type != SOCK_STREAM) failures++;
  int sock_error = -1;
  socklen_t error_len = sizeof(sock_error);
  if (getsockopt(listener, SOL_SOCKET, SO_ERROR,
                 &sock_error, &error_len) < 0 || sock_error != 0) {
    printf("so-error=%d errno=%d\n", sock_error, errno); failures++;
  }

  struct stat st;
  if (fstat(listener, &st) < 0) {
    printf("fstat errno=%d\n", errno); failures++;
  } else {
    printf("fstat isock=%d mode=%o\n", S_ISSOCK(st.st_mode) ? 1 : 0,
           (unsigned)st.st_mode);
  }
  close(listener);

  /* AF_INET6 / SOCK_RAW は未対応 */
  errno = 0;
  int bad = socket(AF_INET6, SOCK_STREAM, 0);
  saved = errno;
  printf("inet6 fd=%d errno=%d expected=%d\n", bad, saved, EAFNOSUPPORT);
  if (bad >= 0 || saved != EAFNOSUPPORT) failures++;
  errno = 0;
  bad = socket(AF_INET, 3 /* SOCK_RAW */, 0);
  saved = errno;
  printf("raw fd=%d errno=%d expected=%d\n", bad, saved, EPROTONOSUPPORT);
  if (bad >= 0 || saved != EPROTONOSUPPORT) failures++;

  /* 未接続 TCP の recv / getpeername は ENOTCONN */
  int unconnected = socket(AF_INET, SOCK_STREAM, 0);
  errno = 0;
  n = recv(unconnected, buf, sizeof(buf), 0);
  saved = errno;
  printf("unconnected-recv n=%d errno=%d expected=%d\n",
         (int)n, saved, ENOTCONN);
  if (n >= 0 || saved != ENOTCONN) failures++;
  struct sockaddr_in peer;
  socklen_t peer_len = sizeof(peer);
  errno = 0;
  rc = getpeername(unconnected, (struct sockaddr *)&peer, &peer_len);
  saved = errno;
  if (rc >= 0 || saved != ENOTCONN) failures++;
  close(unconnected);

  /* TCP bind は listen まで保留: 重複は listen で EADDRINUSE */
  int first = socket(AF_INET, SOCK_STREAM, 0);
  int second = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in dup_addr = loopback_addr(19305);
  if (bind(first, (struct sockaddr *)&dup_addr, sizeof(dup_addr)) < 0) failures++;
  if (listen(first, 4) < 0) failures++;
  if (bind(second, (struct sockaddr *)&dup_addr, sizeof(dup_addr)) < 0) {
    printf("dup-tcp-bind errno=%d\n", errno); failures++;
  }
  errno = 0;
  rc = listen(second, 4);
  saved = errno;
  printf("dup-listen rc=%d errno=%d expected=%d\n", rc, saved, EADDRINUSE);
  if (rc >= 0 || saved != EADDRINUSE) failures++;
  close(first);
  close(second);

  /* スロット上限 8: 9 個目は EMFILE、close で返却され再利用できる */
  int many[8];
  for (int i = 0; i < 8; i++) {
    many[i] = socket(AF_INET, SOCK_STREAM, 0);
    if (many[i] < 0) { printf("many[%d] errno=%d\n", i, errno); failures++; }
  }
  errno = 0;
  int ninth = socket(AF_INET, SOCK_STREAM, 0);
  saved = errno;
  printf("ninth fd=%d errno=%d expected=%d\n", ninth, saved, EMFILE);
  if (ninth >= 0 || saved != EMFILE) failures++;
  for (int i = 0; i < 8; i++) close(many[i]);
  int again = socket(AF_INET, SOCK_DGRAM, 0);
  if (again < 0) { printf("again errno=%d\n", errno); failures++; }
  close(again);

  printf("misc failures=%d\n", failures);
  return failures == 0 ? 0 : 1;
}

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  int port = argc > 2 ? atoi(argv[2]) : 0;
  if (strcmp(argv[1], "tcp-server") == 0) return tcp_server(port);
  if (strcmp(argv[1], "tcp-client") == 0) return tcp_client(port);
  if (strcmp(argv[1], "udp-server") == 0) return udp_server(port);
  if (strcmp(argv[1], "udp-client") == 0) return udp_client(port);
  if (strcmp(argv[1], "refused") == 0) return refused(port);
  if (strcmp(argv[1], "misc") == 0) return misc();
  return 2;
}
`

let wasmCache = null
function netWasm() {
  if (wasmCache != null) return wasmCache
  const dir = mkdtempSync(join(scratch, 'tmp/wasi-'))
  const src = join(dir, 'main.c')
  const out = join(dir, 'main.wasm')
  writeFileSync(src, NET_C)
  execFileSync('clang', [
    '--target=wasm32-unknown-wasip1',
    `--sysroot=${sysroot}`,
    '-resource-dir', sysroot,
    `-I${join(sysroot, 'include/wasm32-wasip1')}`,
    `-I${join(sysroot, 'include')}`,
    `-I${join(root, 'src/avfs/guest')}`,
    `-L${join(sysroot, 'lib/wasm32-wasip1')}`,
    '-o', out, src,
    join(root, 'src/avfs/guest/socket.c')
  ], { stdio: 'pipe', env: { ...process.env, TMPDIR: join(scratch, 'tmp') } })
  wasmCache = readFileSync(out)
  return wasmCache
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
      node: 'node.worker.js', wasi: 'wasi.worker.js', elf: 'elf.worker.js'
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
  return { manager }
}

async function spawnNet(manager, argv) {
  let out = ''
  const waiters = []
  const proc = await manager.spawn({
    runtime: 'wasi',
    cwd: '/home/user',
    argv,
    wasmBytes: netWasm(),
    onStdout: (d) => {
      out += typeof d === 'string' ? d : new TextDecoder().decode(d)
      for (const waiter of [...waiters]) waiter()
    },
    onStderr: (d) => { out += `[stderr]${typeof d === 'string' ? d : new TextDecoder().decode(d)}` }
  })
  const waitFor = (needle, timeoutMs = 30000) => new Promise(
    (resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timeout waiting ${needle}: ${out}`)),
        timeoutMs)
      const check = () => {
        if (out.includes(needle)) {
          clearTimeout(timer)
          resolve()
        }
      }
      waiters.push(check)
      check()
    })
  return { proc, waitFor, output: () => out }
}

const skipNoSysroot = !existsSync(sysroot) && 'sysroot が無い'

test('C/WASI 2プロセス: TCP echo（bind/listen/poll/accept/recv/send/write/read/shutdown）',
  { skip: skipNoSysroot, timeout: 120000 },
  async () => {
    const { manager } = await makeManager()
    const server = await spawnNet(manager, ['net', 'tcp-server', '19301'])
    await server.waitFor('listening port=19301')
    const client = await spawnNet(manager, ['net', 'tcp-client', '19301'])
    const [serverResult, clientResult] = await Promise.all([
      server.proc.exit, client.proc.exit
    ])
    assert.equal(clientResult.code, 0, client.output())
    assert.equal(serverResult.code, 0, server.output())
    assert.match(server.output(), /poll ready=1 revents=1/)
    assert.match(server.output(), /accepted addr-family=1 addr-port=[1-9]\d*/)
    assert.match(server.output(), /peer port=\d+ addr=127\.0\.0\.1/)
    assert.match(server.output(), /server done total=9/)
    assert.match(client.output(), /connected local=\d+ peer=19301/)
    assert.match(client.output(), /client poll ready=1/)
    assert.match(client.output(), /client got:hello tcp/)
  })

test('C/WASI 2プロセス: UDP sendto/recvfrom + connect/send/recv',
  { skip: skipNoSysroot, timeout: 120000 },
  async () => {
    const { manager } = await makeManager()
    const server = await spawnNet(manager, ['net', 'udp-server', '19302'])
    await server.waitFor('udp-listening port=19302')
    const client = await spawnNet(manager, ['net', 'udp-client', '19302'])
    const [serverResult, clientResult] = await Promise.all([
      server.proc.exit, client.proc.exit
    ])
    assert.equal(clientResult.code, 0, client.output())
    assert.equal(serverResult.code, 0, server.output())
    assert.match(server.output(), /udp recv:ping1 from=\d+/)
    assert.match(server.output(), /udp recv:ping2 from=\d+/)
    assert.match(client.output(), /udp got:pong:ping1 from=19302/)
    assert.match(client.output(), /udp got2:pong:ping2/)
  })

test('C/WASI: ECONNREFUSED',
  { skip: skipNoSysroot, timeout: 120000 },
  async () => {
    const { manager } = await makeManager()
    const proc = await spawnNet(manager, ['net', 'refused', '19399'])
    const result = await proc.proc.exit
    assert.equal(result.code, 0, proc.output())
    assert.match(proc.output(), /refused rc=-1 errno=14 expected=14/)
  })

test('C/WASI: misc（EADDRINUSE/MSG_PEEK/SO_RCVTIMEO/非ブロッキング等）',
  { skip: skipNoSysroot, timeout: 120000 },
  async () => {
    const { manager } = await makeManager()
    const proc = await spawnNet(manager, ['net', 'misc'])
    const result = await proc.proc.exit
    assert.equal(result.code, 0, proc.output())
    assert.match(proc.output(), /available=1/)
    assert.match(proc.output(), /peek:peekme/)
    assert.match(proc.output(), /after-peek:peekme/)
    assert.match(proc.output(), /fstat isock=1/)
    assert.match(proc.output(), /misc failures=0/)
  })

// --- モック NetClient による単体検証 ---
class FakeTcp {
  constructor({ data = '', remotePort = null } = {}) {
    this.data = new TextEncoder().encode(data)
    this.offset = 0
    this.remotePort = remotePort
    this.localPort = null
    this.listening = false
    this.closed = false
    this.sent = []
    this.pending = null
    this.shutdownWriteCalled = false
    this.shutdownReadCalled = false
  }

  get available() { return this.data.length - this.offset }
  get eof() { return this.available === 0 }
  get writable() { return !this.closed }
  get writeFree() { return 65536 }

  listen(port) { this.localPort = port; this.listening = true }
  connect(port) { this.remotePort = port; this.localPort = 40000 }
  accept() {
    const sock = this.pending
    this.pending = null
    return sock
  }

  readAvailable(length) {
    const chunk = this.data.slice(this.offset, this.offset + length)
    this.offset += chunk.length
    return chunk
  }

  read(length) { return this.readAvailable(length) }
  writeAvailable(data) { this.sent.push(data.slice()); return data.length }
  shutdownWrite() { this.shutdownWriteCalled = true }
  shutdownRead() { this.shutdownReadCalled = true }
  close() { this.closed = true }
}

class FakeUdp {
  constructor() {
    this.localPort = null
    this.closed = false
    this.sent = []
    this.inbox = []
  }

  get available() {
    return this.inbox.length === 0 ? 0 : 8 + this.inbox[0].data.length
  }

  bind(port) { this.localPort = port }
  send(data, port, address) {
    this.sent.push({ data: data.slice(), port, address })
    return data.length
  }

  recvAvailable() { return this.inbox.shift() ?? null }
  recv() { return this.inbox.shift() ?? null }
  close() { this.closed = true }
}

test('avfs_net / sock_* / poll_oneoff / fd_fdstat_get（モック NetClient）', () => {
  const listener1 = new FakeTcp()
  listener1.pending = new FakeTcp({ data: 'x', remotePort: 50001 })
  const listener2 = new FakeTcp()
  const conn2 = new FakeTcp({ data: 'hi', remotePort: 50002 })
  listener2.pending = conn2
  const udp = new FakeUdp()
  udp.inbox.push({
    data: new TextEncoder().encode('ping'), port: 9999, address: '127.0.0.1'
  })
  const tcpQueue = [listener1, listener2]
  const net = {
    tcpSocket: () => tcpQueue.shift(),
    udpSocket: () => udp
  }
  const { imports, netImports, setMemory } = createWasiImports({
    fsSync: {}, args: ['test'], net
  })
  const memory = new WebAssembly.Memory({ initial: 1 })
  setMemory(memory)
  const dv = () => new DataView(memory.buffer)
  const mem = () => new Uint8Array(memory.buffer)
  const S = 1024
  const LOOPBACK = 0x0100007f

  assert.equal(netImports.available(), 1)

  // avfs accept 経路
  assert.equal(netImports.socket(1, 0, S), 0)
  const listenFd1 = dv().getUint32(S, true)
  assert.equal(netImports.bind(listenFd1, 1234, LOOPBACK), 0)
  assert.equal(netImports.listen(listenFd1, 4), 0)
  assert.equal(netImports.accept(listenFd1, 0, S + 4, S + 8), 0)
  assert.equal(dv().getUint32(S + 8, true), 50001) // peer port
  assert.equal(dv().getUint32(S + 12, true), LOOPBACK) // peer s_addr 生値
  assert.equal(imports.fd_close(dv().getUint32(S + 4, true)), 0)
  assert.equal(imports.fd_close(listenFd1), 0)
  assert.equal(listener1.closed, true)

  // poll_oneoff（listen 中 read ready）+ sock_accept 経路
  assert.equal(netImports.socket(1, 0, S), 0)
  const listenFd2 = dv().getUint32(S, true)
  assert.equal(netImports.bind(listenFd2, 1235, 0), 0)
  assert.equal(netImports.listen(listenFd2, 4), 0)
  const inPtr = S + 1024
  const outPtr = S + 2048
  dv().setBigUint64(inPtr, 5n, true)
  dv().setUint8(inPtr + 8, 1) // fd_read
  dv().setUint32(inPtr + 16, listenFd2, true)
  assert.equal(imports.poll_oneoff(inPtr, outPtr, 1, S + 3072), 0)
  assert.equal(dv().getUint32(S + 3072, true), 1)
  assert.equal(dv().getBigUint64(outPtr, true), 5n)
  assert.equal(dv().getUint8(outPtr + 10), 1)

  assert.equal(imports.sock_accept(listenFd2, 0, S + 4), 0)
  const connFd = dv().getUint32(S + 4, true)
  // fd_fdstat_get: SOCKET_STREAM=6
  assert.equal(imports.fd_fdstat_get(connFd, S + 16), 0)
  assert.equal(dv().getUint8(S + 16), 6)

  // sock_recv MSG_PEEK -> fd_read で全量 -> EOF
  const iovPtr = S + 4096
  const bufPtr = S + 8192
  dv().setUint32(iovPtr, bufPtr, true)
  dv().setUint32(iovPtr + 4, 1, true)
  assert.equal(imports.sock_recv(connFd, iovPtr, 1, 1, S + 32, S + 36), 0)
  assert.equal(dv().getUint32(S + 32, true), 1)
  assert.equal(String.fromCharCode(mem()[bufPtr]), 'h')
  dv().setUint32(iovPtr + 4, 8, true)
  assert.equal(imports.fd_read(connFd, iovPtr, 1, S + 32), 0)
  assert.equal(dv().getUint32(S + 32, true), 2)
  assert.equal(new TextDecoder().decode(mem().subarray(bufPtr, bufPtr + 2)), 'hi')
  assert.equal(imports.fd_read(connFd, iovPtr, 1, S + 32), 0)
  assert.equal(dv().getUint32(S + 32, true), 0) // EOF

  // sock_send / sock_shutdown / fd_close
  mem().set(new TextEncoder().encode('yo'), bufPtr)
  dv().setUint32(iovPtr + 4, 2, true)
  assert.equal(imports.sock_send(connFd, iovPtr, 1, 0, S + 32), 0)
  assert.equal(dv().getUint32(S + 32, true), 2)
  assert.equal(new TextDecoder().decode(conn2.sent[0]), 'yo')
  assert.equal(imports.sock_shutdown(connFd, 2), 0) // SHUT_WR
  assert.equal(conn2.shutdownWriteCalled, true)
  assert.equal(imports.fd_close(connFd), 0)
  assert.equal(conn2.closed, true)
  assert.equal(imports.fd_close(listenFd2), 0)

  // 非ソケット fd への sock_* は ENOTSOCK
  assert.equal(imports.sock_shutdown(1, 3), ERRNO.NOTSOCK)

  // UDP: bind / fdstat DGRAM / recvfrom / sendto / close
  assert.equal(netImports.socket(2, 0, S), 0)
  const udpFd = dv().getUint32(S, true)
  assert.equal(netImports.bind(udpFd, 2345, LOOPBACK), 0)
  assert.equal(imports.fd_fdstat_get(udpFd, S + 16), 0)
  assert.equal(dv().getUint8(S + 16), 5) // SOCKET_DGRAM
  assert.equal(netImports.recvfrom(udpFd, bufPtr, 64, 0, S + 40, S + 32), 0)
  assert.equal(dv().getUint32(S + 32, true), 4)
  assert.equal(dv().getUint32(S + 40, true), 9999)
  assert.equal(
    new TextDecoder().decode(mem().subarray(bufPtr, bufPtr + 4)), 'ping')
  mem().set(new TextEncoder().encode('pong'), bufPtr)
  assert.equal(netImports.sendto(udpFd, bufPtr, 4, 0, 9999, LOOPBACK, S + 32), 0)
  assert.equal(udp.sent[0].port, 9999)
  assert.equal(netImports.close(udpFd), 0)
  assert.equal(udp.closed, true)

  // 非ループバックは EADDRNOTAVAIL（8.8.8.8 の s_addr 生値）
  assert.equal(netImports.socket(2, 0, S), 0)
  const udpFd2 = dv().getUint32(S, true)
  assert.equal(
    netImports.sendto(udpFd2, bufPtr, 1, 0, 53, 0x08080808, S + 32),
    ERRNO.ADDRNOTAVAIL)
  assert.equal(netImports.close(udpFd2), 0)
})

test('net 未指定: available=0 / socket は ENOSYS / sock_* は ENOTSUP', () => {
  const { imports, netImports, setMemory } = createWasiImports({
    fsSync: {}, args: ['test']
  })
  setMemory(new WebAssembly.Memory({ initial: 1 }))
  assert.equal(netImports.available(), 0)
  assert.equal(netImports.socket(1, 0, 1024), ERRNO.NOSYS)
  assert.equal(imports.sock_shutdown(1, 3), ERRNO.NOTSUP)
  assert.equal(imports.sock_accept(1, 0, 1024), ERRNO.NOTSUP)
  assert.equal(imports.sock_recv(1, 1024, 0, 0, 2048, 2052), ERRNO.NOTSUP)
  assert.equal(imports.sock_send(1, 1024, 0, 0, 2048), ERRNO.NOTSUP)
})
