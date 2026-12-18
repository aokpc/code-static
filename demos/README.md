# デモプログラム群

追加実装機能を個別にテストできるデモです。初回起動時に
`~/workspace/browser-ide-demos-1.0.0.zip` が追加されます。CLIツールdebを
`dpkg -i` で導入した後、`unzip` で `~/workspace/demos` へ展開してください。

## 個別デモ

| 機能 | ファイル | 実行 |
|---|---|---|
| Python cv2.imshow | `python/cv2_imshow_demo.py` | `python python/cv2_imshow_demo.py` |
| Python tkinter | `python/tkinter_demo.py` | `python python/tkinter_demo.py` |
| Python Qt (PySide6) | `python/qt_demo.py` | 設定 `browser-ide.runtime.python.pyside6=native` 後 `python python/qt_demo.py` |
| Python socket | `python/socket_demo.py` | `python python/socket_demo.py` |
| Python serial | `python/serial_demo.py` | `python python/serial_demo.py`（loop://確認。実機はコメント参照） |
| Python pygame | `python/pygame_demo.py` | `python python/pygame_demo.py` |
| Python threading | `python/threading_demo.py` | `python python/threading_demo.py` |
| Python subprocess | `python/subprocess_demo.py` | `python python/subprocess_demo.py` |
| Node http | `node/http_demo.js` | `node node/http_demo.js` |
| Node net/dgram | `node/net_dgram_demo.js` | `node node/net_dgram_demo.js` |
| Node child_process | `node/child_process_demo.js` | `node node/child_process_demo.js` |
| C Wayland | `c/wayland_demo.c` | `clang c/wayland_demo.c /usr/share/avfs-guest/wayland-client.c -o /tmp/wl && /tmp/wl` |
| C socket | `c/socket_demo.c` | `clang c/socket_demo.c /usr/share/avfs-guest/socket.c -o /tmp/sock && /tmp/sock` |
| C termios | `c/termios_demo.c` | `clang c/termios_demo.c /usr/share/avfs-guest/termios.c -o /tmp/term && /tmp/term` |
| ELF Wayland | `elf/wayland-demo-app` | `./elf/wayland-demo-app`（事前コンパイル済み。ソース `elf/wayland_demo_app.c`） |

実行は `workspace/demos` をカレントにして行ってください
（`cd ~/workspace/demos`）。

## 複合テスト

### ctypes + C shared

```sh
cd composite/ctypes
clang -shared foo.c -o foo.so
python main.py
```

### tkinter → Qt subprocess

```sh
python composite/tkinter_qt/tk_main.py
```

tkinterのボタンでQt（`qt_child.py`）をsubprocess起動します。
Qtは設定 `browser-ide.runtime.python.pyside6=native` が必要です。

### UDP GUI（4シェル同時起動）

同じUDPポート40000で通信し合うGUIアプリです。Python tkinterが
ハブ（40000待ち受け）で、他は定期pingを送り、ハブが全ピアへ
ブロードキャスト返信します。4つのシェルでそれぞれ実行してください。

```sh
python composite/udp_gui/python_udp_tk.py
node composite/udp_gui/node_udp_http.js
clang composite/udp_gui/c_udp_gui.c /usr/share/avfs-guest/wayland-client.c /usr/share/avfs-guest/socket.c -o /tmp/cudp && /tmp/cudp
./composite/udp_gui/elf-udp-gui
```

Nodeはhttpページにも受信ログを表示します。C/ELFは受信で色が変わります。

### TCP CLI（待ち受け/接続を引数で切替）

同じポートで通信するCLIです。1つのシェルで待ち受け、別のシェルで
接続してください。言語の組み合わせは自由です。

```sh
python composite/tcp_cli/python_tcp.py listen 40001
node composite/tcp_cli/node_tcp.js connect 40001 hello
clang composite/tcp_cli/c_tcp.c /usr/share/avfs-guest/socket.c -o /tmp/ctcp && /tmp/ctcp listen 40001
./composite/tcp_cli/elf-tcp connect 40001 hello
```

## 制限

- serial実機はChrome/Edgeデスクトップのみ。デモはloop://で確認します
- Qtは既定無効です。有効化しないとimport時に案内が出て止まります
- ELFはx86-64静的リンクの事前コンパイル済みバイナリです
