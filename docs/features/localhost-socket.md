# localhostソケット（TCP/UDP）

同一オリジン内のプロセス同士がTCP/UDPで通信できる
localhost専用ソケットです。Node.js / Python / C（WASI）/
ELFの各実行系で使え、言語を跨いだプロセス間通信も
できます。外部ネットワークへの接続はありません。

## 使い方

Node.js（`net` / `dgram`）:

```js
const net = require('net')
const server = net.createServer((sock) => {
  sock.on('data', (d) => sock.write(d))
})
server.listen(8080, '127.0.0.1')

const client = net.connect(8080, '127.0.0.1', () => {
  client.write('hello')
})
client.on('data', (d) => console.log(d.toString()))
```

Python（`socket` シム。Jupyterセルでも使えます）:

```python
import socket

with socket.create_connection(('127.0.0.1', 8080)) as s:
    s.sendall(b'hello')
    print(s.recv(1024))
```

サーバー側は通常の `bind` / `listen` / `accept` /
`recv` / `sendall`、UDPは `sendto` / `recvfrom` が
使えます。`settimeout` / `setblocking`、
`create_server`、`socketpair` にも対応し、
`threading` と併用できます。

C（WASI）はguestスタブを一緒にコンパイル・リンクします:

```sh
clang server.c /usr/share/avfs-guest/socket.c -o server
./server
```

ヘッダは `/usr/include/socket.h` です。ELF（x86-64）は
無改造のAF_INETで使えます（AF_INET6の `::1` 等は同一
localhostへ写像され、`poll` / `select` / `epoll` にも
対応します）。

アドレスは `127.0.0.1` のみで、`localhost` / `0.0.0.0`
は同等として扱います。それ以外は `EADDRNOTAVAIL` です。

## code-staticでの実装方法

- ホスト側（main thread）の `SocketRegistry`
  （`src/avfs/net/sockets.js`）をProcessManagerが1つ保持し、
  全プロセスで1つのlocalhost名前空間を共有します。
  accept待ちキュー（backlog既定16）と中継ポンプを持ちます。
- ゲストには起動時にソケットスロット8個を事前配布します。
  1スロットはTCPリング対64KiB×2＋UDPデータグラム
  リング対64KiB×2です。制御はSAB同期RPC、データ面は
  リング直接読み書きです（ポンプ中継のためゼロコピーでは
  ありません）。
- TCPはストリーム型で、リング容量がフロー制御になります。
  切断・半閉鎖も伝播します。UDPは順序固定で、
  長さプレフィックス付きレコードにより境界を保持します。
  宛先不在・受信満杯はドロップします。
- 接続先: Node `net` / `dgram`（非ブロッキング
  ポーリング）、Python `socket` シム（表示チャネル無しでも
  常時設置。シム本体は `?raw` importでworkerへ同梱）、
  C/WASI（`avfs_net` 拡張＋guestスタブ `socket.h` /
  `socket.c`。実FSの `/usr/include` と
  `/usr/share/avfs-guest` へ配置）、ELF（blink fork資産の
  hostnet/hostepoll入りビルド）。
- 常駐ゲスト（Jupyterカーネル）用に
  `ProcessManager.serveNetChannel()` があり、セル間で
  チャネルを保持します。
- `spec.net` は既定でwasi/elf/node/pythonで有効、
  `false` で無効化できます（内部設定）。

## 制限

- 同時ソケットは1プロセス8個までです（超過は `EMFILE`）。
- IPv6の実体・DNS・ブロードキャストはありません。
  外部接続もできません。
- TCPの `bind` は遅延され、`EADDRINUSE` は `listen` 時に
  出ます（`bind` 時ではありません）。
- ELFのblocking待ち中はシグナルで割り込めません。
- Nodeのnested Worker子（`child_process` /
  `worker_threads` 子）にはnetチャネルが届きません。
- Pythonの `fileno()` は `-1` で、`select` / `asyncio` の
  fd経路は未対応です。
- Javaのソケットは未対応です。
