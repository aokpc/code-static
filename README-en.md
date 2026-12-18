# browser-ide

[日本語](README.md)

A vscode.dev-style static-page IDE that runs entirely in the browser.
Virtual shell / virtual FS / real-folder editing / C (clang) / Python /
Node.js / Linux ELF / Arduino / git / collaborative editing, with no
server of its own. See [DESIGN.md](DESIGN.md) for design details and
history (Japanese).

The editor is built on @codingame/monaco-vscode-api (the real VSCode
workbench, embedded). Static hosting is all it needs (currently Cloudflare Pages at
https://code-static.pages.dev/ ; the former version remains on
GitHub Pages at https://aokpc.github.io/code-static/ and shows a
notice linking to the current version, and the former domain
staticode.f5.si redirects to the current URL).

## Features

### Editor and UI

- The VSCode workbench itself (Explorer, tab editor, terminal, SCM,
  Extensions view, ...). Japanese/English UI switching
  (setting `browser-ide.locale`, default ja; on first launch only,
  `?lang=en` / `?lang=ja` also works and never overwrites an existing
  user's setting). Built-in messages live in a typed catalog
  (`src/i18n/`, ja/en) and follow the display language
- Syntax highlighting and language features for C / C++ / Python /
  Markdown / JSON / HTML / CSS / JavaScript / TypeScript
  (HTML/CSS/JS/TS via the official default extensions, lazy-loaded
  when a matching file is opened)
- LSP (language servers also run in Workers, lazy-started when a
  matching file is opened):
  - C/C++: clangd 23.1.5. Diagnostics, completion, hover, go-to-definition,
    signature help, semantic highlighting. Roots without
    compile_commands.json get generated default flags (wasm32-wasip1);
    existing compile_commands.json / .clangd are respected.
    Arduino .ino/.cpp/.h files are analyzed with AVR flags
  - Python: basedpyright 1.40.2. Diagnostics, completion, hover,
    go-to-definition, semantic highlighting. Packages installed via pip
    are visible to import resolution and completion
  - Definition targets such as sysroot headers (`/sysroot`), typeshed
    stubs (`/typeshed-fallback`), and Arduino headers (`/arduino`,
    `/libraries`) are served read-only to the editor
  - Startup state in the status bar. Can be disabled via
    `browser-ide.lsp.clangd.enabled` / `browser-ide.lsp.pyright.enabled`.
    A server crash does not break the editor
- Extensions: search, install, enable/disable, and uninstall from
  Open VSX (open-vsx.org) in the standard Extensions view
  (the Microsoft Marketplace is not used, per its terms).
  Manual .vsix installation (file/URL, with a trust confirmation dialog)
  is also supported. **Only web extensions work**; native or
  Node-dependent extensions cannot run. Auto-update is off by default.
  **Security note: installed extension JS can access the workspace.
  Only install extensions you trust**
- Built-in features are split into per-feature built-in extensions
  (core / terminal / clang / python / clangd / pyright / git /
  preview-server / preview-ui / workspace / collab / arduino / elf /
  deb / node, ...), listed under @builtin in the Extensions view and
  individually disable-able (takes effect on reload). The activity bar
  has icons for collaborative editing, Arduino, and an extensions list
  including built-ins
- PDF viewing: opening a .pdf file shows it in the built-in PDF viewer
  (pdf.js loaded lazily from CDN, page rendering, zoom, re-render on
  file change). The Open VSX vscode-pdf (tomoki1207.pdf) extension is a
  node-main extension and does not run in this IDE (see DESIGN)
- Jupyter notebooks: opening an .ipynb file shows the standard VSCode
  notebook UI for viewing, editing, and saving cells (code/markdown),
  and code cells run in the shared Python (Pyodide) worker
  (variables persist across cells; last-expression results, display(),
  matplotlib figures, and input() are supported, with kernel restart,
  clear-outputs, and new-notebook commands). The official Jupyter
  extension ships no kernel and assumes a remote server, so this is a
  built-in extension on the Notebook API instead of a fork (see DESIGN).
  A trust confirmation dialog appears when opening a notebook.
  ipywidgets, debugging, and non-Python kernels are not supported
- Lightweight settings preset (apply/restore a set of settings that
  reduce rendering and memory load), debug info display (service worker
  state, extension records, worker states), clear-cache command,
  PWA install support

### File system

The virtual FS is ZenFS (@zenfs/core + @zenfs/dom); editor saves and
shell operations act on the same FS directly. The `/home` storage is
owned by a VFS daemon Worker, shared by the editor, shell, and
new-runtime (async-vfs) processes.

- `/home` … persisted in OPFS by default (falls back to IndexedDB
  automatically when OPFS is unavailable, with a startup notice).
  The old workspace (IndexedDB `browser-ide-home`) is not migrated
  and stays on the legacy version, so this version starts with a
  fresh workspace; bring files over via zip export/import or a
  fresh git clone. The `browser-ide.runtime.fs.backend` setting
  (opfs / indexeddb) switches the backend, but files in the other
  backend do not come back automatically (takes effect after
  reload). VSCode user data, extension records, and git tokens stay
  in IndexedDB as before. The workspace lives at
  `/home/user/workspace` (`~/workspace`). Sample files
  (README.md / main.c / main.py / main.js / main.mjs / site/) are seeded
  only when empty; an existing workspace is never overwritten.
  `~/.bashrc` and `~/.bash_history` also live here
- On first launch the workspace opened is `~/workspace`
  (`/home/user/workspace`). If a workspace file already exists, its
  saved folders are respected and never overwritten
- `/workspace` … symlink to `/home/user/workspace` (compatibility)
- `/tmp` … in-memory
- `/mnt/<name>` … an opened real folder (edited in place; Chrome/Edge
  only. The handle is stored in IndexedDB and restored on revisit after
  re-granting permission. External changes are detected by 3-second
  polling)
- Folder upload (webkitdirectory; works without File System Access,
  with progress, cancel, and collision confirmation)

### Shell

A pseudo-terminal, "Browser IDE Shell": help / echo / printf / ls / cat /
pwd / cd / mkdir / touch / rm / cp / mv / ln / tree / grep / wc / head /
tail / env / export / alias / source / bash / sh (scripts, -c, piped
input, subshell isolation) / which / chmod / test / clear / whoami /
date, and more. `chmod [-R] <mode> <path>` accepts octal (755) and
symbolic (u+x) modes; permission bits are stored in ZenFS inodes and
persisted (`ls -l` shows them as `-rwxr-xr-x`). Shebang scripts run
directly via `./script.sh` (execute permission required; without it the
shell reports permission denied with exit code 126.
`#!/usr/bin/env python3` and similar delegate to the matching runtime;
sh scripts on rootfs/PATH also run by name). Clang link output,
.deb-extracted files, and npm bin shims get the execute bit.
Pipes, redirection (`>` `>>` `<` `2>` `2>&1`), `&&` `||` `;`, `$?`,
control flow (if/while/until/for/case, break/continue/shift),
command substitution (`$(...)` and backticks), parameter expansion
(`${var:-default}`, `${var#pattern}`, …), arithmetic expansion
`$((...))`, word splitting, glob expansion (`*.txt`), and subshells
`(...)`, so typical sh scripts (ps2pdf, etc.) run as-is.
Line editing (Ctrl+A/E/K/U/W, Alt+B/F/D, history, full-width character
support), and coloring (prompt, ls file types, grep matches, input-line
highlighting; disable via NO_COLOR or `browser-ide.shell.color`).
`~/.bashrc` is loaded at startup and history is persisted.
Copy/paste: Cmd+C / Cmd+V (Mac), Ctrl+Shift+C/V.

### Runtimes

Each runtime lazy-loads in a dedicated Worker and runs on a snapshot of
the collection scope. The scope can be changed via
`browser-ide.fs.collectRoot`: `cwd` (default, under the current
directory only), `home` (under `/home/user`, excluding system data
under `.local`), or `workspace` (under `/home/user/workspace`). The
working directory does not change, and a wider scope makes files
outside the cwd accessible by relative and absolute paths (for ELF,
references escaping the blink mount via `../` are not possible). If the
cwd is outside the scope (e.g. under /mnt), only the cwd subtree is
collected. Writes, deletions, and renames are synced back to
the workspace while running, not just at exit (clang outputs sync at
compile completion). The reverse direction (editor edits into a running
guest) is not synced. Collection limits default to 2000 files / 64 MB
(Node: 20000 files / 256 MB) and can be changed via
`browser-ide.fs.collectMaxFiles` / `collectMaxTotalMB` /
`nodeCollectMaxFiles` / `nodeCollectMaxTotalMB`. Limits apply to the
whole widened scope.
Interactive stdin uses a SharedArrayBuffer + Atomics.wait blocking
channel (requires cross-origin isolation; where unavailable, interactive
input becomes EOF while piped/redirected input still works).

- **C/C++**: `clang main.c -o a.out && ./a.out`. YoWASP clang 22 is
  lazy-loaded from a CDN in a Worker (about 23 MB first time, cached
  afterwards). `./a.out` runs under WASI (@bjorn3/browser_wasi_shim).
  Interactive scanf, argv, and file I/O under the cwd are supported.
  wasm32, so `sizeof(long)==4`. Ctrl+C stops it.
  `clang -shared foo.c -o foo.so` builds an Emscripten-compatible side
  module (.so-format wasm) callable from Python via
  `ctypes.CDLL("./foo.so")` (clang++ works too; C++ STL, exceptions,
  and setjmp supported). The `wasm-ld` command is also exposed.
  Limitations: it runs in the same memory space as Python, so a bug in
  the .so crashes Python; headers are borrowed from wasi, so errno
  (use `__errno_location`), pthread types, etc. have ABI traps;
  threads are unverified; wasm exception handling on Safari is
  unverified
- **Python**: `python main.py` / `-c` / `-m` / REPL. Pyodide 314.0.8
  (Python 3.14.2) lazy-loaded from a CDN. Interactive input(),
  tracebacks, and exit codes. Packages installed with
  `pip install/uninstall/list/freeze/show` (via micropip;
  `python -m pip` also works) persist in
  `~/.local/lib/python3.14/site-packages`
  (pure-Python wheels and official Pyodide packages only).
  **Security note: the direct `import js` bridge is disabled, but this
  is not a complete sandbox. Do not run untrusted Python code**
- **Node.js (custom compatibility implementation)**:
  `node [script.js] [args...]` (REPL with no arguments, `-e`/`-p`,
  `--input-type=module`, piped scripts) and
  `npm install <pkg>[@version]` / `npm install` / `npm uninstall` /
  `npm list` / `npm run <script>` / `npm test` / `npm start` /
  `npm exec <bin>`. V8 runs the JS directly in a dedicated Worker with a
  Node API compatibility layer. CommonJS require resolution and ESM
  (.mjs, type:module, top-level await, import.meta, dynamic import,
  CJS interop) are supported. TypeScript (.ts / .mts / .cts / .tsx /
  .jsx) also runs, transformed by esbuild-wasm (MIT, lazy-loaded)
  without type checking; NodeNext-style imports where ./foo.js refers
  to ./foo.ts resolve too. npm fetches from registry.npmjs.org and
  handles semver resolution, integrity (SHA-512) verification,
  package.json / package-lock.json writing, and bin shims. Scripts
  (including pre/post) run in the IDE shell with node_modules/.bin
  first on PATH. node_modules persists in the workspace.
  An http / https pseudo-server is supported: an express server such as
  `app.listen(3000)` is viewable in the browser at a preview-SW URL
  printed in the terminal (same-origin preview only, responses are
  buffered, no WebSocket). fetch / http.get to localhost reach your
  own server. child_process (spawn / exec / execFile / fork, plus the
  sync variants) delegates to the IDE shell, so shell builtins,
  python, clang, npm, and node (in a separate Worker) run as children.
  worker_threads (Worker / parentPort / workerData / MessageChannel,
  including eval workers) runs in nested Workers, with child file
  changes reflected back to the parent and host. Streams support
  objectMode, backpressure, pipeline, async iteration, and Web
  Streams conversion.
  Core modules are a subset: process / Buffer / console / timers /
  path / events / util / stream / assert / url / querystring /
  string_decoder / os / tty / readline / crypto (createHash /
  createHmac / PBKDF2 / scrypt / HKDF, etc.) / http / https /
  child_process / worker_threads / zlib (async) / module.
  Not supported: dns / tls and
  similar network/process modules, native addons (.node), install
  scripts, and require(ESM) from CJS. Unsupported features fail with
  an explanatory error
- **Linux ELF**: `./prog.elf` / `elf <file> [args]`. @specy/x86 7.0.0,
  a wasm build of blink (x86-64 user-mode emulation), lazy-loaded from
  a CDN. x86-64 ELF only. Statically linked musl/glibc and dynamically
  linked glibc are supported. Interactive scanf, argv/env, file I/O,
  and exit codes work. Interactive TUIs (ncurses etc.) are supported
  (alternate-screen detection switches to raw input; terminal size is
  passed via COLUMNS/LINES at launch). The in-IDE clang targets wasm
  only, so ELFs must be brought in from outside
- **Java**: with `browser-ide.runtime.java.enabled` (default true),
  `java Main.java` / `java -jar app.jar` / `java -cp classes Main` /
  `javac Main.java` work (OpenJDK 21 Zero/Emscripten; about 66.5 MB
  fetched from the same origin on first use, SHA-256 checked, then
  cached). Headless runs execute in a Worker on the shared FS and can
  be killed with Ctrl+C. See GUI execution below for AWT/Swing

#### GUI execution (Wayland virtual display)

A Wayland compositor core plus an XWayland shim provides a virtual
display shown as a single editor tab (the display tab), shared by all
processes. It is enabled by `browser-ide.runtime.display.enabled`
(default true), and the resolution is fixed by
`browser-ide.runtime.display.width` /
`browser-ide.runtime.display.height` (default 640x400; changes apply
immediately and are re-notified to connected clients). The picture is
only scaled to fit the tab, but the zoom in/out buttons at the
bottom-left of the display tab change the resolution itself by
10/9x / 9/10x keeping the aspect ratio, and the fit button matches
the resolution width to the tab aspect based on the current height
(width = height x tab width / tab height). Both write back to the
settings; limits are width 320-3840 and height 240-2160.
The tab does not open on connection alone;
it opens when a window is created (Wayland map / X11 MapWindow).
Closing the tab only stops rendering - processes keep running and no
close request is sent - and it reopens when a new window appears, not
on updates to existing windows. While the canvas has focus, all key
and mouse input goes to the guest and VSCode keybindings do not
apply; click the tab bar first to move focus back.
Guests receive `DISPLAY=:0`,
`WAYLAND_DISPLAY=/run/user/1000/wayland-0`, and
`XDG_RUNTIME_DIR=/run/user/1000`.
GL rendering and GLX/DRI3 are not supported; Safari on a real device
is unverified for the IDE side.

- **Python GUI**: tkinter runs on real Tcl/Tk and Qt on real
  PySide6 (the built-in shims have been removed). Image display is provided as `cv2_imshow`
  (no pip needed for display alone) so it never conflicts with real
  OpenCV: image processing uses real OpenCV via
  `pip install opencv-python` (the official Pyodide package,
  ~11 MB) and `import cv2`. When real cv2 is installed,
  `import cv2_imshow` automatically patches cv2's 15 highgui
  functions (imshow / waitKey / waitKeyEx / namedWindow /
  destroyWindow / destroyAllWindows / setMouseCallback /
  resizeWindow / moveWindow / setWindowTitle / getWindowProperty /
  createTrackbar / getTrackbarPos / setTrackbarPos /
  setTrackbarMax), so `cv2.imshow` / `cv2.waitKey` work as usual.
  Originals are saved in `cv2_imshow.original_cv2_functions` and
  can be restored with `cv2_imshow.restore_cv2()`. Import warnings
  explain this split and prompt the pip install.
  `opencv_imshow` is a compatibility alias. pygame runs
  on the official Pyodide
  pygame-ce 2.5.7 package (~1.5 MB wheel, preloaded when the code
  touches pygame) with a wrapper that wires only display / event /
  key / mouse to the display tab; drawing, sprites and fonts are
  real pygame-ce. Mixer audio, OpenGL, fullscreen, grab and IME
  are unsupported (`pygame.init()` returns `(2, 2)`),
  `Surface.convert()` / `convert_alpha()` raise (use `copy()`),
  and no Japanese font is bundled. Serial communication works
  through a pyserial-compatible shim (no pip needed; real pyserial
  cannot open ports in a browser, so the shim relays to WebSerial).
  Opening `serial.Serial('webserial', 9600)` shows a notification
  button that opens the port picker. Granted ports can be opened
  without the picker via the device names from
  `serial.tools.list_ports.comports()` (`webserial:0`, etc.).
  One real port per process; WebSerial requires desktop
  Chrome / Edge. xonxoff / dsrdtr and mark / space parity are
  unsupported. `serial_for_url('loop://')` is a loopback.
  `serial_for_url('arduinosim://')` talks to the Arduino
  emulator's Serial (writes go to the sketch's Serial input,
  reads return its Serial output; opening fails while no sketch
  is loaded in the emulator, and baudrate etc. are ignored).
  PySide6 is disabled by default:
  importing it prints a message prompting you to enable it in
  settings and stops. Set
  `browser-ide.runtime.python.pyside6=native` to enable real
  PySide6 6.12.1 (QtCore / QtGui / QtWidgets only, no
  Qml/Quick): a separately distributed GPL-3.0-only package
  (`public/pyside6/`, corresponding source alongside it) whose
  ~13.4 MB wheel is downloaded only when PySide6 is imported
  under native, with the enablement notice printed at that point
  (runs that do not import it download and print nothing); the
  Python worker is discarded after a run that imported it. Japanese text uses a
  Noto Sans CJK JP subset (JIS level-1 core plus supplement;
  outside the subset shows as tofu, no IME). Download or
  enable failures make that import fail with an error. When native is enabled, the official .pyi
  stubs (QtCore/QtGui/QtWidgets, ~224 KB) are downloaded lazily
  and supplied to Pyright for completion and diagnostics (not
  supplied while disabled; toggling the setting restarts Pyright
  automatically). A plain `python gui.py` shows up in the
  display tab. tkinter always uses real Tcl/Tk 9.0.5 (Xft +
  fontconfig + a Noto Sans CJK JP subset for Japanese text, JIS
  level-1 core plus supplement; characters outside the subset
  show as tofu, no IME). It downloads ~9.6 MB of assets on first
  use and discards the Python worker afterwards, so the next
  Python start is slower. If asset download fails,
  `import tkinter` fails (there is no fallback)
- **Java GUI**: the `java` command decides automatically (there is
  no separate `java-gui` command). With the display tab enabled,
  `java` takes the GUI path and AWT/Swing windows appear via
  XWayland. The default `browser-ide.runtime.java.guiMode=xwayland`
  runs in a Worker on the shared FS and can be killed with Ctrl+C.
  `copy` / `overlay` are in-page fallbacks: no force-kill
  (cooperative close only) and snapshot file I/O of the cwd tree.
  `javac` / `-version` / `-Djava.awt.headless=true` / `DISPLAY=''`
  always run headless; with the display disabled, AWT/Swing windows
  are not shown (a headless exception may occur). Rendering
  reproduction is minimal: grabs, selections, cursors, clipboard,
  and IME are not forwarded
- **C GUI**: a WASI program connects as a Wayland client. Compile
  and link the guest stub (`wayland-client.c` under
  `/usr/share/avfs-guest/`, headers under `/usr/include/`) with your
  code; it is a minimal API, not a libwayland port (for example,
  wl_shm pools are created with `avfs_shm_create_pool()` instead of
  fd+mmap). A plain `./a.out` shows up in the display tab
- **ELF GUI**: an x86-64 ELF can connect over AF_UNIX as a Wayland
  (`/run/user/1000/wayland-0`) or X11 (`/tmp/.X11-unix/X0`) client.
  A plain `./prog.elf` shows up in the display tab. X11 goes through
  a shim with minimal request coverage, so full X clients such as
  GTK are unverified; GLX/DRI3 are not supported
#### localhost sockets (TCP/UDP)

Processes in the same origin can communicate over TCP/UDP
(SAB rings with a host relay; the address is 127.0.0.1 only,
`localhost` / `0.0.0.0` are treated the same, anything else is
`EADDRNOTAVAIL`; no external connections, DNS, or broadcast).
Node.js uses `net` / `dgram`, Python uses a `socket` shim
(always enabled, also in Jupyter cells), C/WASI uses the guest
stub (compile and link `/usr/include/socket.h` with
`/usr/share/avfs-guest/socket.c`), and ELF uses unmodified
AF_INET / AF_INET6 (::1 etc. map to the same localhost).
Cross-language inter-process communication works.
Limits: at most 8 simultaneous sockets per process (`EMFILE`
beyond that), TCP `EADDRINUSE` surfaces at listen time,
Python `fileno()` is -1 so select/asyncio fd paths are
unsupported, ELF blocking waits cannot be interrupted by
signals, and Node child_process / worker_threads children do
not receive the socket channel. Java sockets are unsupported.
- **dpkg / apt**: `dpkg -i <file.deb>` extracts Debian/Ubuntu .deb
  packages (amd64/all, xz/zst/gz) into a persistent rootfs
  (`~/.local/rootfs`), making nano, jq, etc. runnable from PATH
  (TUIs included). `apt install <name>` auto-fetches through a
  Cloudflare Worker CORS proxy (submodule `apt-proxy-worker/`, default
  `https://code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian`, setting
  `browser-ide.apt.mirrorUrl`), with a SHA256 chain check from Release
  to the Packages index to the .deb (no PGP verification).
  Maintainer scripts are not run. Missing dependencies are reported
  with links. Example: after `apt install ghostscript`,
  `ps2pdf input.ps` converts to PDF (blink interpretation is slow;
  even one page can take tens of seconds). On first startup, a
  "Downloading additional files" notification is shown while a single
  .deb (about 3.1 MB, SHA-256 verified) containing nano / find / tar /
  zip / unzip / vi / vim / make is added as
  `~/workspace/browser-ide-cli-tools_1.1+debian13_amd64.deb`. It is not
  extracted automatically; install it with `dpkg -i`. Existing files are
  not overwritten, and after completion there is no notification or
  re-download
- Demo programs: a zip (about 1.0 MB, SHA-256 verified) covering the
  added features (cv2.imshow / tkinter / Qt / socket / serial / pygame /
  threading / subprocess / Node http, net/dgram, child_process /
  C Wayland, socket, termios / ELF Wayland, plus composite tests) is
  also added on first startup as
  `~/workspace/browser-ide-demos-1.0.0.zip`. After installing the .deb,
  extract it with `unzip` into `~/workspace/demos`; see
  `demos/README.md` there
- Feature documentation: a zip of Markdown docs (usage, implementation
  notes, and limitations for the added features: tkinter, PySide6,
  pygame-ce, cv2_imshow, pyserial, localhost sockets, Wayland display,
  Java GUI, ELF/make, threading, Node compatibility, C guest stubs,
  etc.; sources in `docs/features/`) is also added on first startup as
  `~/workspace/browser-ide-feature-docs-1.0.0.zip`. After installing
  the .deb, extract it with `unzip` into `~/workspace/feature-docs`.
  Profiles that already completed the initial download receive only
  this zip once (deleted .deb / demos zip files are not re-added)

### Arduino (ATmega328P only, Uno/Nano)

- From the Arduino activity-bar view: board selection, new sketch
  (empty setup()/loop()), new example (official, bundled-library, and
  installed-library examples listed by source and copied in), compile,
  upload, and serial monitor/plotter. The shell equivalents
  `arduino compile/upload/emulate/monitor/new/lib ...` also work.
  The target sketch is inferred from the active tab etc.
- The compiler is a wasm build of avr-gcc 7.3.0 + binutils 2.42
  (@horang-corp/avr-gcc-wasm), lazy-loaded from a CDN, linked against
  Arduino core / avr-libc / Wire / SPI / Servo etc. to produce a .hex.
  Flash (max 32256 bytes) and SRAM (2048 bytes) usage is shown.
  An object cache (content hash, IndexedDB) speeds up recompiles.
  Each compile stage (asset fetch, tool fetch/wasm instantiation,
  cc1plus/avr-as/avr-ld/avr-objcopy runs) is logged with timings to
  the Arduino output channel. If progress and logs stop for 120
  seconds, the worker is terminated and compilation retries once
  automatically (self-recovery for hangs seen on Safari)
- Upload uses WebSerial + STK500v1 (Uno/Nano 115200 bps, Nano old
  bootloader 57600 bps, DTR reset and verification).
  WebSerial requires desktop Chrome/Edge
- The serial monitor (input field, line-ending and baud selection,
  timestamps) and serial plotter (Arduino IDE-style multi-series and
  labeled series, legend, autoscale) share the port and can be shown
  simultaneously
- Library manager: search the official index by name and install the
  latest version (dependency resolution, SHA-256 verification, persisted
  under `~/.local/arduino/libraries/`; libraries whose architectures
  are not avr/all are rejected). Importing a .zip from the workspace
  also works. Libraries detected from #include participate in
  compilation and in clangd completion / go-to-definition
- "Run in emulator": runs the compiled .hex in the built-in emulator
  (avr8js, fetched lazily from a CDN when first used). The display is
  a parts view (@wokwi/elements images, falling back to built-in
  drawing if unavailable) plus wiring only; wires glow according to the connected
  pin's H/L level (average level for PWM). Circuit data prefers
  `diagram.json` in the sketch folder (Wokwi-format part diagram;
  LED / button / potentiometer / LCD1602 / servo parts react to the
  running sketch), otherwise a default pin13→resistor→LED diagram.
  `circuit.txt` (CircuitJS1 circuit text) is no longer used. Serial
  output is relayed to the monitor/plotter
- `diagram.json` editor: opening diagram.json shows a custom editor
  for adding/deleting/dragging parts, adding/deleting pin connections,
  and editing attributes (color, resistance, label, ...). Parts are
  shown as @wokwi/elements images (fetched lazily from a CDN with
  SHA-256 verification when the editor opens; simple rendering if the
  fetch fails), and attributes (LED color, resistance, ...) are
  reflected in the images. Saving is the normal file save and
  round-trips with text editing. Unsupported parts and unknown fields
  are preserved

### git

Shell `git` command (isomorphic-git, directly on ZenFS) plus SCM view
integration.

- Local: init / status / add / commit / log / diff / branch /
  checkout・switch / merge / restore / reset / rm / mv / config /
  remote / stash / tag / rev-parse / show, each with `-h` help.
  Respects .gitignore and discovers the repo root from subdirectories
  and under /mnt. Commit/merge need an author identity
  (`user.name` / `user.email` or GIT_AUTHOR_NAME / GIT_AUTHOR_EMAIL);
  clone does not
- Remote: clone / fetch / pull / push go through the public CORS proxy
  https://cors.isomorphic-git.org. Auth PATs are kept in session memory
  by default. Explicitly setting one via the command
  "Browser IDE: Set Git HTTPS token" persists it in browser IndexedDB
  (outside the workspace), bound to its destination host, and it is
  only ever sent to that host. It is never written to the workspace,
  .git/config, settings.json, or logs.
  **A stored token is effectively plaintext: do not use it on shared
  machines, and keep its permissions minimal. Note the public proxy
  in the path**
- SCM view: staged / changed / untracked groups, badges, commit box,
  diff display, staging actions, branch display and switching
- Initial clone: adding `?initgitrepo=https://example.com/foo/bar.git`
  clones that repository into `/workspace/bar` (repository name from the
  URL tail, `.git` stripped; name collisions get a numeric suffix and
  never overwrite). On first launch no samples are seeded and the IDE
  starts after cloning (only the repository folder at the top level).
  If already initialized, a dialog asks first and cloning happens only
  on approval. Only https URLs are allowed (no embedded credentials);
  authentication uses the stored host-bound token. On clone failure the
  reason is shown and the IDE starts normally. The parameter is removed
  from the URL after processing

### Google Drive integration

Syncs the `gdrive` folder in the workspace (`workspace/gdrive`, fixed) with a dedicated Google Drive folder. Files outside `gdrive` are not synced. Connect
from the account menu at the bottom left ("Sign in to Google Drive")
or the command "Browser IDE: Connect to Google Drive". Sign-in runs
in a dedicated auth page popup, and the scope is `drive.file` only
(access is limited to the dedicated folder and files you pick; the
rest of your Drive is never read). The token is stored in the
browser, expires after about an hour, and is deleted on disconnect.
The dedicated folder name is the `browser-ide.drive.folderName`
setting (default `browser-ide`).

- Saving is explicit by default; connecting alone uploads nothing.
  Use the large "Sync" button in the Source Control view (with a
  pending count when applicable; upload-only is in its dropdown)
  or the command. Sync is
  bidirectional, including pulling Drive-side updates. The
  `browser-ide.drive.autoSave` setting (off by default) enables
  automatic saving (interval:
  `browser-ide.drive.autoSaveDebounceSeconds`)
- The SCM view groups conflicts, local changes, Drive-side updates,
  and unsynced files, with diffs and editor gutter change markers.
  Conflicts are never overwritten; click one to open the 3-way merge
  editor and resolve it (or adopt the local / Drive side)
- On first connect, `workspace/gdrive` is created and a `.gdignore`
  file (.gitignore-compatible) is created inside it to drive
  exclusion matching.
  `.git` / `node_modules` / `__pycache__` are always excluded.
  Empty folders are not synced
- Picker import (copy existing files you select individually into
  `workspace/gdrive`) and a
  change-history view (diff, restore, copy, and pin past revisions)
  are supported. Google native formats such as Google Docs are not
  read or written

### Preview serving

The command "Browser IDE: Preview folder" (Ctrl+Alt+V, or right-click
in Explorer) serves a folder over HTTP, viewable in an editor tab
(WebviewPanel) and via a new-tab URL. Default index.html, relative path
resolution, 404 page, and automatic change detection with live reload
(including creation/deletion). The serving engine (preview-server) and
UI (preview-ui) are separate extensions; disabling the UI does not stop
serving.

- Default is the cross-origin mode: files are synced to a preview host
  (setting `browser-ide.preview.hostUrl`, default
  `https://code-static-prev-host.pages.dev/`; submodule `preview-host/`) whose
  service worker serves them. Served JS cannot reach the IDE origin
  (the workspace). A Cloudflare Worker in front of the host adds
  COEP/CORP headers so it embeds under Safari too
- Clearing the setting selects same-origin mode: the IDE service worker
  intercepts and serves directly from ZenFS.
  **JavaScript execution in served content is refused by default**
  (blocked via CSP, with a warning and a link to settings; only live
  reload passes via nonce). To run JS, explicitly enable the setting
  `browser-ide.preview.sameOrigin.allowScripts`. Served JS then runs on
  the IDE origin and can reach the workspace, so only for your own
  trusted code. Serving stops while the IDE tab is closed
- If the host is unreachable, falling back to same-origin mode is
  offered. New-tab viewing in cross-origin mode is limited to 700 KB
  total. In both modes anyone with the URL can view the content, so do
  not serve folders containing secrets

### Collaborative editing

Yjs + y-webrtc. From the collaborative-editing activity-bar view:
start/join/stop sharing, participant list, invite link, chat (with
unread count), and display-name setting. Workspace files sync in real
time (text at character level, binaries up to 256 KB; large files and
.git/node_modules excluded; creation/deletion and remote cursors
supported). Chat supports file attachments (up to 512 KB) and sending
the editor selection (clicking opens the file at that line).
Shared terminal: the host's shell I/O can be broadcast to all
participants (input permission chosen at start: view-only, the default
and recommended, or allow participant input).
Signaling uses y-webrtc's public servers by default
(setting `browser-ide.collab.signalingUrls`); data flows directly over
WebRTC P2P.
**Security note: anyone who knows the room name (and password) can read
and write. Do not share folders containing secrets. Joining overwrites
same-named local files with the peer's content. Terminal output is
visible to all participants, and allowing input lets peers run commands
in your workspace**

### Caching, offline, memory

A single service worker (`public/coi-serviceworker.js`) provides both
cross-origin isolation and caching. The app shell is cached per build,
and CDN toolchains (pinned version URLs) are cached cache-first
separately, so tools keep working on offline revisits once fetched.
JS fetched from CDNs is verified against known SHA-256 hashes before
execution (wasm assets fetched internally by libraries are exempt).
If a hashed asset 404s etc., the cache is purged and the page reloads
once automatically (self-heal); a manual
"Browser IDE: Clear all caches and reload" command also exists
(IndexedDB data such as the workspace is not deleted).
If the IDE itself fails to start, the recovery page `recovery.html`
(linked from the boot-error screen, or via the
"Browser IDE: Open Recovery Page (Clear Storage)" command) bypasses
the Service Worker and can clear the workspace, settings, extensions,
git token, caches, Service Worker registration, etc., per item or all at once.

First-download sizes (gzip, approximate): app shell about 3.6 MB
(about 13.5 MB including lazy chunks), HTML/CSS/JS/TS language assets
about 5 MB, clang about 27 MB, Pyodide about 6.4 MB, clangd about
21.6 MB (about 17.3 MB if clang was already fetched), Pyright about
3.2 MB. Using everything totals roughly 65 MB.

Large workers (clangd / Pyright / TS and HTML language servers / clang /
Pyodide) stay resident and wasm memory does not shrink, so using
everything exceeds 1 GB for Chrome as a whole. Idle large workers are
stopped to release memory (setting
`browser-ide.memory.idleShutdownMinutes`, default 10, 0 disables;
never while running, in a REPL, or while a target tab is open;
Python imports and REPL variables are lost).

## Use in education

Designed to be usable as-is for programming classes at school.

- **No installation**: everything runs inside the browser sandbox, so
  no software deployment or administrator rights are needed on student
  devices. Opening a URL gives everyone the same environment, removing
  the time usually lost to setup problems
- **Works on iPads**: runs in Chrome / Edge / Safari / Firefox, so the
  same materials and steps work on school Chromebooks and iPads alike.
  Flashing real Arduino hardware (WebSerial) is Chrome / Edge only
- **No account, free**: no sign-up or login. Data is stored in the
  browser (IndexedDB) by default and workspace contents are not sent
  to a server (except features explicitly used, such as collaborative
  editing, preview serving, and git push)
- **Offline revisits**: after the first fetch, assets are cached by
  the service worker, so revisiting and running code works even on
  unstable classroom networks (not-yet-fetched toolchains and package
  installs still need connectivity)
- **Many subjects in one environment**: C / C++ (clang), Python,
  Node.js, HTML/CSS/JS preview, Arduino (compile, upload, serial
  monitor/plotter, emulator), and Linux ELF execution, without
  switching environments per lesson. Completion and diagnostics
  (clangd / Pyright) also run in the browser
- **Collaboration and git**: collaborative editing (shared cursors,
  chat, shared terminal) supports pair work and teacher walkthroughs,
  and git integration connects to submission and history workflows.
  `?initgitrepo=` can distribute a course repository and open it
  directly

Notes for adoption:

- Whether this works under school filtering (i-FILTER and similar)
  depends on the category assigned to the hosting domains and on
  whether each feature's endpoints pass. **Verify on actual school
  devices and the school network before adopting it** (category
  decisions vary by product and configuration; nothing here is
  guaranteed). Current domains are the IDE at
  `code-static.pages.dev`, preview at
  `code-static-prev-host.pages.dev`, and apt proxy at
  `code-static-apt-cors.aokpcgithub.workers.dev` (the emulator is
  built in and has no dedicated domain; the former version at
  `aokpc.github.io` and the former domain `staticode.f5.si`,
  which redirects to the current URL, also remain).
  There is no guarantee pages.dev / workers.dev passes either, so
  confirm on real devices first and, if needed, ask the
  administrator about categorization or whitelisting. See the
  "教育機関フィルタリング対策" (educational filtering) section of
  [DESIGN.md](DESIGN.md) for the migration history
- Endpoints (contacted only when the feature is used; most are cached
  after first fetch): toolchain CDNs (cdn.jsdelivr.net, unpkg.com),
  package fetching (registry.npmjs.org, PyPI, downloads.arduino.cc,
  open-vsx.org), git remotes (through cors.isomorphic-git.org), apt
  (through the proxy to Debian mirrors), and collaborative editing
  (y-webrtc public signaling + WebRTC P2P, which may fail where UDP
  is blocked). See [domains.md](domains.md) for the measured
  per-feature domain/path list (required/optional, for whitelist
  applications)
- Do not persist git tokens on shared machines. Changing the origin
  (domain) does not carry IndexedDB data over, so back up via zip
  export or git push before migrating

## Development

```sh
git clone --recurse-submodules https://github.com/aokpc/code-static.git
# existing clone: git submodule update --init
npm install
npm run dev        # http://localhost:5173 (with COOP/COEP headers)
npm run typecheck
npm run check-i18n # ja/en catalog key/placeholder consistency
npx tsc -p tsconfig.checkjs.json  # type-check plain JS (SW / preview-host / apt-proxy-worker)
npm run build      # outputs dist/ (about 52 MB; injects SW version/precache list)
python3 scripts/generate-icons.py  # regenerate icon PNGs (uses PIL)
npm run preview
```

Development environment: Node.js per Vite 8 / TypeScript 7 requirements
(Node 20.19+ / 22.12+ as a guide). Dependencies are pinned in
package.json (@codingame packages exactly). When updating toolchains,
check versions and SHA-256 values in `src/core/toolchain.ts` together.

## Deployment

### IDE itself (Cloudflare Pages / GitHub Pages)

The current deployment is Cloudflare Pages at
`code-static.pages.dev` (deployed on pushes to main); the former
version is on GitHub Pages at `aokpc.github.io/code-static/`,
served from the archive branch `legacy/github-io` (branched at
`c081f2e`) and not updated by pushes to main. To fix the former
version, commit and push to `legacy/github-io`, then redeploy by
manually running the workflow on main or pushing to main.
Environments without SharedArrayBuffer support use the former
version; the current version (pages.dev) requires it. Bug fixes
from the full-operation test and the Google Drive account feature
go to both branches; after that, the new runtime work updates
main only and the former version stays frozen.

- Cloudflare Pages: Workers & Pages → Pages → Connect to Git,
  production branch `main`, build command
  `npm run typecheck && npm run build`, output directory `dist`,
  environment variable `NODE_VERSION=24`
- GitHub Pages: Settings → Pages → Source "GitHub Actions";
  `.github/workflows/pages.yml` builds and deploys
  (`base: './'`, so project-site subpaths work too)

COOP/COEP are not fixed to a single static header value; the
service worker adds them per browser (credentialless for
Chromium/Firefox, require-corp for WebKit). The first visit
reloads once automatically to enable isolation. Submodule
contents are not needed to build or deploy the IDE. The former
domain `staticode.f5.si` redirects to the current URL via a
Cloudflare redirect rule.

### Preview host / apt proxy (submodules)

- `preview-host/` (aokpc/code-static-prev-host): served by
  Cloudflare Pages at `code-static-prev-host.pages.dev`, with
  COEP/CORP headers for Safari set via `_headers`. See
  [preview-host/README.md](preview-host/README.md)
- `apt-proxy-worker/` (aokpc/code-static-apt-cors): a single-file
  Cloudflare Worker relaying only allowlisted official mirrors.
  Deployment is an operator task (redeployable from the repository via
  the dashboard's GitHub integration). See
  [apt-proxy-worker/README.md](apt-proxy-worker/README.md)

To update a submodule, commit and push in the submodule repository
first, then commit the new reference in this repository.

For the migration history to the pages.dev / workers.dev setup,
see the educational-filtering section of [DESIGN.md](DESIGN.md).

## Layout

`src/` is organized by feature (core / shell / arduino / collab / git /
preview / deb / node / lsp / workers / i18n; only the entry
`src/main.ts` sits at the top).

- `src/main.ts` … bootstrap that decides the display language and
  loads the app
- `src/core/` … workbench setup (setup.ts / app.ts), virtual FS
  (vfs.ts), folder mounting (folder.ts), initial workspace
  (workspace.ts; seed files are real files under
  `src/sample-workspace/`), built-in extension definitions
  (builtin-extensions.ts), VSIX (vsix.ts), built-in file serving
  (builtin-files.ts), upload (upload.ts), extensions list UI
  (extensions-view.ts), debug info (debug.ts), lightweight preset
  (lightweight.ts), cache clearing (cache.ts), CDN verification
  (integrity.ts), single toolchain URL definition (toolchain.ts),
  MIME table (mime.ts), and shared walking/limits/validation helpers
- `src/shell/` … shell core (shell.ts), runtime host side (tools.ts),
  pseudo-terminal (terminal.ts), SAB stdin (stdin-channel.ts),
  worker protocol (tool-protocol.ts)
- `src/workers/` … clang / wasm / elf / python / arduino / node workers
  (fs-sync.ts is the shared write-time sync)
- `src/lsp/` … LSP client, VSCode API bridge, clangd / Pyright startup
- `src/git/` … shell git (git.ts), SCM integration (scm.ts),
  token host binding (git-auth-host.ts)
- `src/preview/` … preview serving engine (preview-server.ts) and UI
  (preview-ui.ts)
- `src/collab/` … collaborative editing (file sync, chat, shared terminal)
- `src/arduino/` … Arduino compile/upload, library management, examples,
  serial UI, emulator integration
- `src/deb/` … .deb installation (dpkg / apt, rootfs management)
- `src/node/` … npm command (npm.ts, host-side implementation)
- `src/i18n/` … message catalogs (messages.ja.ts / messages.en.ts) and
  `t()` / display-language resolution
- `public/coi-serviceworker.js` … service worker (COOP/COEP injection +
  PWA cache; version, precache list, toolchain URLs, and MIME table are
  injected at build time)
- `public/lsp/clangd.worker.js` … classic worker running clangd.wasm
- `preview-host/` / `apt-proxy-worker/` … git submodules (above)
- `public/manifest.webmanifest` / `public/icons/` … PWA manifest and icons
- `scripts/` … icon generation, catalog checking

`window.__browserIde` is exposed for verification (to be removed when
complete).

## Limitations

- Target browsers are current Chrome / Edge / Firefox / Safari
  (build target esnext; ES2022+, service workers, Cache Storage,
  IndexedDB, WebAssembly, and module workers are assumed)
- Per-feature requirements: opening folders needs the File System
  Access API (Chrome/Edge only), Arduino upload needs WebSerial (same),
  clangd and interactive stdin need SharedArrayBuffer (cross-origin
  isolation required; Safari gets there via COEP require-corp, and
  clangd startup is decided by actually probing shared-memory
  postMessage — where sharing is impossible, editing/compiling/running
  still work without clangd), collaborative editing needs WebRTC
- Extensions are web extensions only. The extension host iframe is
  same-origin, so external web extensions show a sandbox warning.
  Disabling a built-in extension takes effect on reload
- Runtimes only see the current directory tree (limits/exclusions as
  above); run from the project root. Stdin is line-based (cooked mode);
  character-at-a-time input does not arrive until Enter. Pipelines run
  stages sequentially and captured output is truncated at 32 MB.
  Using the same runtime from multiple terminals serializes
- External changes under /mnt are detected by polling, up to 3 seconds
  late; .git / node_modules and beyond 5000 entries are excluded;
  detection is by mtime+size only
- LSP covers /workspace and /mnt only (max 2000 files / 32 MB).
  Pyright's virtual FS is seeded at startup, so a .py created later and
  never opened may not join import resolution until opened or Pyright
  is restarted. clangd's generated compile_commands likewise reflects
  the source list at startup
- Preview limitations as described above (same-origin execution in
  same-origin mode; snapshot limits and shared session origin in
  cross-origin mode; anyone with the URL can view)
- No debugger, tasks.json, real processes (parallel execution, job
  control, fork, signals), Remote SSH / Dev Containers, Jupyter, or
  Settings Sync. Node.js and shell compatibility have ceilings and are
  not fully compatible with the real thing
- `/home` uses OPFS storage (IndexedDB fallback when unavailable)
  and the old workspace is not migrated (see "File system" above).
  Opening multiple tabs of the same origin at once is not supported
  yet (the later tab fails to start). Browsers without
  SharedArrayBuffer cannot use the new runtime and are directed to
  the legacy version (aokpc.github.io/code-static)

## Libraries used

### Bundled (npm dependencies, included in dist)

| Library | Purpose | License |
|---|---|---|
| @codingame/monaco-vscode-api 41.0.0 and other @codingame packages | VSCode workbench, services, default extensions, Japanese pack | MIT |
| @zenfs/core 3.0.0 / @zenfs/dom 1.4.0 | Virtual FS | MIT |
| @bjorn3/browser_wasi_shim 0.4.2 | WASI execution | MIT / Apache-2.0 |
| isomorphic-git 1.45.10 / buffer 6.0.3 | git | MIT |
| yjs 13.6 / y-webrtc 10.3 | Collaborative editing | MIT |
| memfs 4.80.1 | Node-compatible fs | Apache-2.0 |
| acorn 8.15 / semver 7.8 | ESM specifier rewriting / npm semver resolution | MIT / ISC |
| events 3.3 / path-browserify 1.0 | Node compatibility polyfills | MIT |
| esbuild-wasm 0.28.2 | TypeScript/JSX transform (lazy-loaded, 14 MB wasm) | MIT |
| Vite 8.3 / TypeScript 7 (dev) | Build / type checking | MIT / Apache-2.0 |

### Lazy-fetched from CDNs (not in dist; service-worker cached)

| Asset | Purpose | License |
|---|---|---|
| @yowasp/clang 22.0.0-git20695-13 (jsDelivr) | clang/clang++, sysroot headers | Apache-2.0 with LLVM exceptions, etc. |
| Pyodide 314.0.8 (jsDelivr) | Python execution, pip | MPL-2.0 |
| @decompme/clangd-wasm-core-small 23.1.5 (unpkg) | clangd | Apache-2.0 with LLVM exceptions |
| browser-basedpyright / basedpyright 1.40.2 (jsDelivr) | Pyright, typeshed | MIT |
| @specy/x86 7.0.0 (jsDelivr) | Linux ELF execution (blink) | ISC |
| @horang-corp/avr-gcc-wasm 0.2.0 (jsDelivr) | avr-gcc / binutils | GPL-3.0 |
| Arduino core / avr-libc / Wire / SPI / Servo / LiquidCrystal / examples | Arduino assets | LGPL-2.1+ / BSD-style, etc. |
| xz-decompress 0.2.3 / fzstd 0.1.1 (jsDelivr) | .deb extraction | MIT |
| pdfjs-dist 6.5.438 (jsDelivr) | PDF viewing (pdf.js) | Apache-2.0 |
| @wokwi/elements 1.9.2 (jsDelivr) | Part images in the diagram.json editor | MIT |
| avr8js 0.21.1 (jsDelivr) | Arduino emulator (ATmega328P execution) | MIT |
| Open VSX (open-vsx.org) | Extension gallery | Per-extension licenses |
| cors.isomorphic-git.org | Public CORS proxy for git remotes | — |

The former circuit emulator avr-circuit-emu (which used CircuitJS1)
is retired and frozen; the emulator is now built into the IDE
(avr8js MIT, parts view + wiring display). No CircuitJS1-derived code
is in this repository.
