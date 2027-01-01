# code-static

[日本語](README.md)

A vscode.dev-like static-page IDE that runs entirely in the browser.
Virtual shell / virtual FS / real-folder editing / C and C++ (clang) /
Python / Node.js / Linux ELF / Java / Arduino / git / Google Drive sync /
collaborative editing — all with no server.
See [DESIGN.md](DESIGN.md) for design details and history, and
[docs/features/](docs/features/README.md) for per-feature usage,
implementation, and limits.

The editor is built on @codingame/monaco-vscode-api (the real VSCode
workbench, embedded). Static hosting is all the deployment it needs.

| Purpose | URL |
|---|---|
| Current version | https://code-static.pages.dev/ |
| Mobile version (lightweight) | https://code-static.pages.dev/mobile |
| Mobile version (workbench, full features) | https://code-static.pages.dev/mobile-workbench |
| Legacy version (no SAB required) | https://aokpc.github.io/code-static/ |
| Preview host | https://code-static-prev-host.pages.dev/ |
| apt proxy | https://code-static-apt-cors.aokpcgithub.workers.dev/ |

The current version requires SharedArrayBuffer (cross-origin isolation);
on unsupported browsers it does not start and instead shows a screen
pointing to the legacy version.
The old domain staticode.f5.si 301-redirects only its root to the current
version (subdomains are not redirected).

On 2026-12-19 the app name and IDs were renamed to code-static
(setting keys `code-static.*`, command IDs, built-in extension IDs,
browser storage names, etc.). Settings, connection tokens, and
installed extensions under the old IDs are not carried over and reset
to their initial state (no migration). Browser data under the old IDs
is deleted on startup. Files in the workspace are not deleted.

## Features

### Editor and UI

- The VSCode workbench itself (Explorer, tabbed editor, terminal, SCM,
  Extensions view, etc.). Japanese/English UI switching
  (setting `code-static.locale`, default `ja`. On first launch only,
  `?lang=en` / `?lang=ja` also works; existing users' settings are not
  overwritten)
- Highlighting and language features for C / C++ / Python / Markdown /
  JSON / HTML / CSS / JavaScript / TypeScript. LaTeX (.tex / .bib) is
  highlighting only; typesetting with uplatex etc. is not available
  (an ELF uplatex was judged impractical given its dependency size and
  generated-file requirements)
- LSP (language servers also run only in Workers, started lazily when a
  target file is opened):
  - C/C++: clangd 23.1.5. Diagnostics, completion, hover, go-to-definition,
    signature help. Async threads are capped with `-j=2`, and the
    clangd.wasm Module is kept on the main thread so restarts avoid
    re-fetching and recompiling. Roots without compile_commands.json get
    generated default flags (assuming wasm32-wasip1); an existing
    compile_commands.json / .clangd is respected.
    Arduino .ino/.cpp/.h files are analyzed with AVR flags
  - Python: basedpyright 1.40.2. Diagnostics, completion, hover,
    go-to-definition. Packages installed with pip are also resolved and
    completed. Type stubs for pyserial / cv2_imshow / PySide6 (when native
    is enabled) are supplied at real paths on the real FS
  - Startup state is shown in the status bar. Can be disabled with
    `code-static.lsp.clangd.enabled` / `code-static.lsp.pyright.enabled`.
    A server crash does not break the editor itself
- Extensions: search, install, enable/disable, and uninstall from Open VSX
  (open-vsx.org) (the Microsoft Marketplace is not used, for licensing
  reasons). Manual .vsix install (file/URL, with a trust confirmation
  dialog) is also supported. Besides Web extensions (browser entry),
  Node extensions (main only) also run in the built-in Node runtime
  (current version only; the legacy version runs Web extensions only).
  Node extensions from the gallery are moved to the built-in Node host
  after a trust confirmation. Webview views/panels and custom editors
  work (Cline's provider setup screen verified). Large Node extensions
  (LaTeX Workshop class) are too slow to be practically usable.
  Terminal shell integration (`shellIntegration.executeCommand`, output reading, exit
  codes, start/end events) also works.
  Extensions with only platform-specific
  VSIX builds use the linux-x64 build (bundled native binaries generally
  do not run). Extensions whose VSIX exceeds 64 MB cannot be installed.
  Native modules (.node) do not work.
  Auto-update is off by default.
  **Security note: installed extension JS can access the workspace.
  Install only extensions you trust**
- Built-in features are split into per-feature built-in extensions, listed
  under @builtin in the Extensions view and individually disableable
  (takes effect on reload)
- PDF viewing: opening a .pdf shows it in the built-in PDF viewer
  (pdf.js fetched lazily from a CDN; page-image rendering, zoom, redraw on
  change). No text selection or search
- Archives: opening a .vsix / .zip / .deb shows a simple one-button screen.
  A .vsix installs as an extension (Web and Node extensions, with a trust
  confirmation), a .zip extracts into a `<name>_unzipped` folder next to the
  original file, and a .deb installs into the rootfs via dpkg
- Jupyter notebooks: .ipynb files can be viewed, edited, and saved in the
  standard VSCode UI, and code cells run on Python (Pyodide) (variables
  persist across cells; last expression, display(), matplotlib figures,
  and input() supported; kernel restart included).
  ipywidgets, debugging, and non-Python kernels are not supported
- Lightweight settings preset, debug info display, clear-all-caches
  command, PWA install support
- Bulk download of the offline cache (command palette:
  "code-static: Download Offline Cache".
  See "Cache, offline, memory, CPU")

### Filesystem

One shared async FS (async-vfs) is used by the editor, the shell, and all
runtimes. There is no pre-run file collection (snapshot step): editor
edits are visible to running guests as-is, and writes take effect
immediately.

- `/home` … persisted in OPFS (the default. If OPFS is unavailable it
  falls back to IndexedDB automatically and says so at startup). The old
  workspace (IndexedDB) is not migrated and stays on the legacy version,
  so the new version starts with a fresh workspace. Bring needed files in
  by opening them in the legacy version, zip export/import, or re-cloning
  with git. The setting `code-static.runtime.fs.backend`
  (opfs / indexeddb) switches the backing store, but files in the other
  store do not come back automatically (takes effect after reload)
- The initial workspace is `~/workspace` (`/home/user/workspace`).
  Samples (README.md / main.c / main.py / main.js / main.mjs / Main.java /
  main.ipynb / site/ etc.) are seeded only when it is empty; an existing
  workspace, saved folders, and settings are not overwritten.
  `/workspace` is a compatibility symlink
- `/tmp` … owned by the VFS daemon (emptied when the daemon starts)
- `/mnt/<name>` … an opened real folder (edited directly. Chrome/Edge
  only. Handles are stored in IndexedDB and can be restored on revisit by
  re-granting permission. External changes are detected by polling every
  3 seconds. Editor saves complete immediately and are synced to the real
  folder in the background (syncing/failed state is shown in the status
  bar; unsynced saves are retried on the next mount))
- Multiple tabs can be used at once. The leader tab owns the VFS daemon;
  other tabs share the same FS via SharedWorker + Web Locks. Closing the
  leader hands over to another tab (on handover, unanswered requests
  error, open handles become invalid, and /tmp is emptied.
  Without SharedWorker / Web Locks, only one tab works)
- Folder upload (webkitdirectory; with progress, cancel, and conflict
  confirmation)
- Guest stubs, Python shims, and the initial FS seed are not embedded via
  `?raw`; they ship as an avfs-files zip (same origin, SHA-256 verified)
  and are extracted at startup to `~/.local/avfs-files/` on the real FS.
  Managed files the user has edited are not overwritten

### Initial files (added on first run)

On first launch, while showing a "downloading additional files"
notification, the following three files are added directly under
`~/workspace` (not extracted; existing files are not overwritten).

- `code-static-cli-tools_1.1+debian13_amd64.deb`
  (nano / find / tar / zip / unzip / vi / vim / make, about 3.1MB)
- `code-static-demos-1.1.0.zip` (demos of the added features, about 1.0MB)
- `code-static-feature-docs-1.0.0.zip`
  (the markdown set from [docs/features/](docs/features/README.md))

Install steps (order matters, since `unzip` itself comes from the deb):

```sh
dpkg -i ~/workspace/code-static-cli-tools_1.1+debian13_amd64.deb
unzip ~/workspace/code-static-demos-1.1.0.zip -d ~/workspace/demos
unzip ~/workspace/code-static-feature-docs-1.0.0.zip -d ~/workspace/feature-docs
```

This is generation-managed: a completed profile receives only newer
generations' files, once. Deleted files are not re-added. A failed fetch
is not marked complete; only the missing files are retried next time.

### Shell

A pseudo-terminal, "code-static Shell". help / echo / printf / ls / cat /
pwd / cd / mkdir / touch / rm / cp / mv / ln / tree / grep / wc / head /
tail / env / export / alias / source / bash / sh / which / chmod / test /
clear / whoami / date, etc. Pipes, redirection (`>` `>>` `<` `2>`
`2>&1`), `&&` `||` `;`, `$?`, control structures (if/while/until/for/case,
break/continue/shift), command substitution, parameter expansion,
arithmetic expansion, word splitting and glob expansion, and subshells
are supported, so typical sh scripts run.
Function definitions, heredocs, background `&`, arrays, and process
substitution are not supported.
Line editing (Ctrl+A/E/K/U/W, history, full-width characters; editing a
wrapped line, recalling history, or resizing does not duplicate lines)
and coloring (disable with NO_COLOR or `code-static.shell.color`).
Reads `~/.bashrc` at startup; history persists in `~/.bash_history`.
Scripts with a shebang run directly via `./script.sh`
(execute permission required; `#!/usr/bin/env python3` etc. delegate to
the matching runtime).
Copy/paste is Cmd+C / Cmd+V (Mac), Ctrl+Shift+C/V.
Interactive stdin is a blocking channel (SAB ring + Atomics.wait), so
scanf / input() etc. work as-is. Ctrl+C stops execution.

### Runtimes

Node / Python / C (clang) / ELF / Java can run concurrently on the same
async FS; pipelines run all stages at once, and job control is supported.
Concurrency is capped per runtime by pool limits
(`code-static.runtime.pool.*`). All runtimes lazy-load in dedicated
Workers.

- **C/C++**: `clang main.c -o a.out && ./a.out`.
  YoWASP clang is lazy-loaded from a CDN in a Worker (cached afterwards).
  `./a.out` runs under WASI. Interactive input such as scanf, argv, and
  file I/O including relative paths are supported. Being wasm32,
  `sizeof(long)==4`.
  `clang -shared foo.c -o foo.so` produces an Emscripten-compatible side
  module (.so-format wasm) callable from Python via
  `ctypes.CDLL("./foo.so")`. `wasm-ld` is also available directly.
  Guest stubs for termios / socket etc. exist as real files under
  `/usr/include/` (headers) and `/usr/share/avfs-guest/` (sources); link
  the stub source along with your code
  (e.g. `clang qa.c /usr/share/avfs-guest/socket.c`).
  stdin/stdout tty-ness is judged separately, so raw input (termios)
  still works even when stdout is redirected.
  Limits: wasm32 output only (no ELF generation), C++ exceptions normally
  cannot link (they can with `-shared`), dependency-file generation such
  as `-MF` is not supported
- **Python**: `python main.py` / `-c` / `-m` / REPL. Pyodide 314.0.8
  (Python 3.14.2) lazy-loaded from a CDN. Interactive input(), tracebacks,
  and exit codes supported. Packages installed with
  `pip install/uninstall/list/freeze/show` (via micropip; `python -m pip`
  also works) persist in `~/.local/lib/python3.14/site-packages`
  (pure-Python wheels and official Pyodide packages only).
  Warm pool (default 2, prepared serially; adjust or disable with
  `code-static.runtime.python.warmPool`).
  threading runs on a cooperative-execution shim assuming JSPI.
  `subprocess.run` / `Popen` spawn child processes by delegation;
  anything the shell can run (ELF, wasm, clang, node, git, python, etc.)
  works.
  **Security note: the direct `import js` bridge is disabled, but this is
  not a complete sandbox. Do not run untrusted Python code**
- **Node.js (custom compatibility implementation)**:
  `node [script.js] [args...]` (REPL with no arguments, `-e`/`-p`,
  `--input-type=module`, piped input) and
  `npm install / uninstall / list / run / test / start / exec`.
  CommonJS require resolution and ESM (.mjs, type:module, top-level await,
  import.meta, dynamic import, CJS interop) are supported.
  TypeScript (.ts / .mts / .cts / .tsx / .jsx) is transpiled with
  esbuild-wasm and run (no type checking).
  npm fetches from registry.npmjs.org and handles semver resolution,
  integrity (SHA-512) verification, writing package.json /
  package-lock.json, and placing bin shims.
  Scripts run in the IDE shell, and node_modules persists in the
  workspace.
  http / https pseudo-servers are supported: an express server such as
  `app.listen(3000)` can be viewed in the browser via a preview-SW URL
  (responses are buffered; WebSocket is not supported).
  `net` / `dgram` run on the localhost sockets described below.
  child_process (spawn / exec / execFile / fork, plus the sync variants)
  delegates to the IDE shell, and worker_threads (Worker / parentPort /
  workerData / MessageChannel, including eval Workers) runs in nested
  Workers. stream supports objectMode, backpressure, pipeline, async
  iterators, etc.
  Core modules are a subset of process / Buffer / console / timers /
  path / events / util / stream / assert / url / querystring /
  string_decoder / os / tty / readline / crypto / http / https / net /
  dgram / child_process / worker_threads / zlib / module.
  Not supported: network modules such as dns / tls, native addons (.node),
  running install scripts, require(ESM) from CJS.
  Unsupported features error with a reason
- **Linux ELF**: `./prog.elf` / `elf <file> [args]`.
  Runs on a blink fork (x86-64 user-mode emulation).
  x86-64 ELF only; statically linked musl/glibc and dynamically linked
  glibc are supported.
  Interactive scanf, argv/env, file I/O, exit codes, and interactive TUIs
  such as ncurses (alternate-screen detection switches to raw input;
  screen size is the terminal size at launch) are supported.
  AF_INET / AF_INET6 map to localhost and work unmodified (see below).
  The in-IDE clang is wasm-only and cannot produce ELF, so this is for
  running ELF binaries brought in from outside
- **Java**: with `code-static.runtime.java.enabled` (default true),
  `java Main.java` / `java -jar app.jar` / `java -cp classes Main` /
  `javac Main.java` are available (OpenJDK 21 Zero/Emscripten.
  About 66.5MB fetched from the same origin on first use only, with
  SHA-256 verification, then cached. Roughly 464MB per process;
  default concurrency 1).
  Headless runs execute in a Worker with direct shared-FS access and can
  be killed with Ctrl+C.
  For GUI (AWT/Swing), see "GUI execution" below

#### GUI execution (Wayland virtual display)

A virtual display built on a Wayland compositor core plus an XWayland
shim lives in an editor tab (the display tab) and can show GUI programs
from Python / Java / C / ELF. Setting
`code-static.runtime.display.enabled` (default true); resolution is
`code-static.runtime.display.width` / `height` (default 640×400,
blue background). Resolution changes apply immediately. The zoom in/out
buttons at the bottom-left of the display tab scale the resolution itself
by 10/9 or 9/10 while keeping the aspect ratio, and the fit button
matches the resolution width to the tab area's aspect ratio based on the
height (all written back to settings; limits are width 320–3840,
height 240–2160).
The display tab is a single tab shared by all processes and opens when
window creation is detected. Closing the tab only stops rendering; the
process keeps running, and the tab reappears when a new window opens.
While the canvas has focus, all keys and mouse input go to the guest, so
move focus first (e.g. by clicking the tab bar) to operate tabs.
Guests receive `DISPLAY=:0` / `WAYLAND_DISPLAY=/run/user/1000/wayland-0` /
`XDG_RUNTIME_DIR=/run/user/1000`.
GL rendering and GLX/DRI3 are not supported.

- **tkinter**: upstream Tcl/Tk 9.0.5 only (the custom shim has been
  removed). A bundled Japanese font (Noto Sans CJK JP subset) enables
  Japanese text. About 9.6MB of assets are fetched on first use only.
  IME and emoji are not supported, and characters outside the subset
  render as tofu. If the fetch fails, `import tkinter` fails
  (there is no fallback)
- **PySide6**: disabled by default (setting
  `code-static.runtime.python.pyside6`, default `disabled`).
  Importing PySide6 while disabled shows a message prompting you to enable
  it and stops with ImportError. Setting it to `native` enables upstream
  PySide6 6.12.1 (QtCore / QtGui / QtWidgets only, no Qml/Quick; a
  separately distributed GPL-3.0-only package, with corresponding source
  placed alongside). Loading is import-triggered: runs that never import
  it neither fetch the roughly 13.4MB wheel nor show anything. If fetching
  or enabling fails, that import stops with an error. With native enabled,
  the official .pyi stubs are supplied to Pyright at real FS paths, so
  completion and diagnostics work (not supplied when disabled; changing
  the setting restarts Pyright automatically).
  Japanese uses the same subset font as tkinter; IME is not supported
- **pygame-ce**: the official Pyodide package 2.5.7 (wheel about 1.5MB,
  pre-fetched when the code touches pygame). Only display, events, keys,
  and mouse are wired to the display tab; drawing, sprites, fonts, etc.
  are real pygame-ce. Mixer audio, OpenGL, fullscreen, grab, and IME are
  not supported, and `pygame.init()` returns `(2, 2)`.
  `Surface.convert()` / `convert_alpha()` error (use `copy()` instead).
  No Japanese font is bundled
- **cv2_imshow**: image display is provided as
  `from cv2_imshow import imshow, waitKey` so it does not clash with real
  OpenCV (usable standalone, no pip needed). For image processing, install
  `pip install opencv-python` (the official Pyodide package) and use real
  OpenCV via `import cv2`. If real cv2 is installed, `import cv2_imshow`
  automatically rewrites 15 of cv2's highgui functions, so `cv2.imshow` /
  `cv2.waitKey` work as-is. The originals are saved and can be restored
  with `cv2_imshow.restore_cv2()`
- **pyserial compatibility**: a pip-free compatibility shim relaying to
  WebSerial (real pyserial cannot open ports inside the browser).
  Opening `serial.Serial('webserial', 9600)` opens the port-picker from a
  notification button. Already-granted ports can be opened without the
  picker via their `serial.tools.list_ports.comports()` device name
  (e.g. `webserial:0`). `serial_for_url('loop://')` is a loopback, and
  `serial_for_url('arduinosim://')` talks to the Arduino emulator's Serial
  (open errors if the emulator is not running; baudrate etc. are ignored).
  At most one real port can be open per process, and WebSerial is
  Chrome / Edge desktop only.
  xonxoff / dsrdtr and mark / space parity are not supported.
  Send/receive with real serial hardware is unverified
- **Java GUI**: the `java` command auto-detects it (no dedicated command).
  AWT/Swing windows appear in the display tab via XWayland. By default it
  runs in a Worker with direct shared-FS access and can be killed with
  Ctrl+C. The in-page fallback path cannot be force-killed, only closed
  cooperatively.
  `javac` / `-version` / `-Djava.awt.headless=true` / `DISPLAY=''`
  always run headless. Grab, selection, cursor, clipboard, and IME are
  not forwarded
- **C GUI**: a Wayland client linked with the guest stub
  (`/usr/include/wayland-client.h` and
  `/usr/share/avfs-guest/wayland-client.c`) is displayed via `./a.out`
  (a minimal API, not a port of libwayland itself)
- **ELF GUI**: x86-64 ELF binaries can connect as Wayland / X11 clients
  over AF_UNIX. X11 goes through a shim supporting a minimal set of
  requests, so full X clients such as GTK are unverified

#### localhost sockets (TCP/UDP)

Processes within the same origin can communicate over TCP/UDP
(SAB ring + host relay. The address is 127.0.0.1 only; `localhost` /
`0.0.0.0` are treated as equivalent, and anything else gets
`EADDRNOTAVAIL`. There is no external connectivity, DNS, broadcast, or
real IPv6).
Node.js uses `net` / `dgram`, Python a `socket` shim (also usable in
Jupyter cells), C/WASI the guest stub (`/usr/include/socket.h` and
`/usr/share/avfs-guest/socket.c`), and ELF unmodified AF_INET / AF_INET6
(::1 etc. map to the same localhost), so cross-language IPC works too.
Limits: at most 8 simultaneous sockets per process (excess gets
`EMFILE`); TCP bind `EADDRINUSE` surfaces at listen time; Python's
`fileno()` is -1 and the select/asyncio fd paths are unsupported; ELF
blocking waits cannot be interrupted by signals; Node child_process /
worker_threads children do not receive the socket channel.
Java sockets are not supported.

#### dpkg / apt / make

- `dpkg -i <file.deb>` extracts Debian/Ubuntu .deb files (amd64/all,
  xz/zst/gz supported) into a persistent rootfs (`~/.local/rootfs`), so
  tools like nano and jq run from PATH (TUIs work too).
  The rootfs top level is overlaid onto `/`, so the shell and editor also
  see it as `/usr/bin/...`, `/etc/...`, etc.
  `man [section] <name>` shows man pages from the rootfs
- User wasm commands (.deb files with Architecture `wasm-em` /
  `wasm32`): an emscripten glue JS + wasm pair (wasm-em) or a pure
  WASI single .wasm (wasm32) declared by a manifest runs by name.
  There is no permission model; it runs with the same full
  privileges as apt packages (the glue JS is arbitrary code; WASI
  is not arbitrary JS but still has full filesystem / network
  access), so installation asks for trust confirmation (a note
  depending on the kind, source, command names). As examples,
  `uplatex-wasm_1.1_wasm-em.deb` (about 30MB, uplatex / dvipdfmx
  with jsarticle and HaranoAji fonts) and the tiny WASI example
  `wcount-wasm_1.0_wasm32.deb` (about 4KB) live in
  `deb-wasm-em/examples/` in the repository. It is not
  part of the initial files: download it manually from GitHub, bring
  it into the workspace, and install it via the archive button or
  `dpkg -i`. Additional LaTeX packages go into a separate
  file-only package `uplatex-wasm-texmf-extra` (import /
  mdframed / pdfpages etc.), not into the main package.
  Format and build instructions:
  [deb-wasm-em/README.md](deb-wasm-em/README.md) (Japanese)
- `apt install <name>` fetches automatically via the apt proxy
  (default `https://code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian`,
  setting `code-static.apt.mirrorUrl`)
  (with a Release→Packages index→.deb SHA256 chain verification; PGP
  signatures are not verified). Maintainer scripts are not run, so
  packages that need generated files (e.g. TeX .fmt) do not work as-is.
  Missing dependencies produce a warning plus a link to
  packages.debian.org.
  Example: after `apt install ghostscript`, `ps2pdf input.ps` converts to
  PDF (slow, as it runs under blink interpretation)
- `make` becomes available by installing the initial-files deb (the ELF
  make runs under blink). `cc` / `gcc` / `c++` / `g++` in recipes map to
  the built-in YoWASP clang, and output is wasm32-wasi (`a.out` runs
  under WASI). Installing an ELF compiler, e.g. `apt install gcc`, makes
  the real binary take precedence over the placeholder. `make -j` warns
  that the jobserver is unsupported and effectively runs serially.
  Recipes can use only shell built-ins, built-in runtimes, and commands
  installed into the rootfs

### Arduino (ATmega328P only, Uno/Nano)

- From the Arduino view in the activity bar: board selection, new sketch
  (setup()/loop() only), new example (official, bundled-library, and
  installed-library examples listed by source and copied), compile,
  upload, and serial monitor/plotter.
  The shell commands `arduino compile/upload/emulate/monitor/new/lib ...`
  also work
- The compiler is a wasm build of avr-gcc 7.3.0 + binutils 2.42
  (@horang-corp/avr-gcc-wasm), lazy-loaded from a CDN, linked with the
  Arduino core / avr-libc / Wire / SPI / Servo etc. to produce a .hex.
  Flash (limit 32256 bytes) and SRAM (2048 bytes) usage are shown.
  An object cache speeds up recompiles
- Uploading uses WebSerial + STK500v1 (Uno/Nano 115200bps, old Nano
  bootloader 57600bps, with DTR reset and verify).
  WebSerial is Chrome/Edge desktop only.
  Real-device upload and Serial features are verified on hardware
- The serial monitor (input field, line-ending setting, baud rate) and
  serial plotter (Arduino IDE-spec multi-series, labeled series) share
  the port and can be shown at the same time
- Library manager: search the official index by name and install the
  latest version (dependency resolution, SHA-256 verification, persisted
  to `~/.local/arduino/libraries/`; libraries whose architectures are not
  avr/all are rejected). .zip import from the workspace also works.
  Libraries detected from #include are covered by compilation and by
  clangd completion and go-to-definition
- Built-in emulator (avr8js, fetched lazily from a CDN at runtime).
  Runs a compiled .hex and shows a parts view (@wokwi/elements images,
  with custom-drawn fallback if fetching fails) plus H/L glow on wiring.
  Circuit data prefers `diagram.json` in the sketch folder, otherwise a
  default pin13→resistor→LED diagram. Creating a new sketch or example
  also generates an empty `diagram.json` containing only an Uno
  (an existing one is never overwritten) Serial output is relayed to the
  monitor/plotter and is also reachable from pyserial via
  `arduinosim://`
- `diagram.json` editor: add/delete parts, drag to move, add/delete
  pin-to-pin connections, edit attributes. Saving is normal file saving
  and round-trips with text editing.
  Unsupported parts and unknown fields are preserved

### git

The shell `git` command (isomorphic-git) plus SCM view integration.

- Local: init / status / add / commit / log / diff / branch /
  checkout / switch / merge / restore / reset / rm / mv / config /
  remote / stash / tag / rev-parse / show. Each subcommand has `-h` help.
  Respects .gitignore and discovers the root from subdirectories and
  under /mnt. commit/merge require an author identity (`user.name` /
  `user.email` or GIT_AUTHOR_NAME / GIT_AUTHOR_EMAIL)
- Manual merge support: on a `git merge` conflict, files with conflict
  markers and an unmerged index are written, `.git/MERGE_HEAD` /
  `MERGE_MSG` are recorded, and the repo enters a mid-merge state.
  Auto-merged parts are staged.
  Edit → `git add` → `git commit` (MERGE_MSG if `-m` is omitted) or
  `git merge --continue` creates a merge commit with a second parent.
  Committing while unresolved, and re-merging, checkout/switch, or stash
  mid-merge, are errors. `git merge --abort` restores only the paths the
  merge touched back to HEAD, preserving unrelated changes. `git status`
  shows short codes such as `UU` and an "Unmerged paths:" section, and
  the SCM view shows a "Merge conflicts" group with a `!` badge and
  disables the commit button while conflicts are unresolved. Opening a
  conflicted file highlights the conflict blocks and offers CodeLens
  actions (Accept Current / Accept Incoming / Accept Both). The SCM
  conflict group's context menu and the editor title can also open it
  in the 3-way merge editor
- Remote: clone / fetch / pull / push go through the public CORS proxy
  https://cors.isomorphic-git.org. pull decomposes into fetch+merge, and
  on conflict enters the manual resolution flow above (SCM sync does not
  proceed to push and shows an error naming the conflicted files).
  An auth PAT is kept only in session memory right after entry; only if
  explicitly configured is it persisted, bound to the destination host, in
  the browser's IndexedDB (outside the workspace) (it is not sent to
  other hosts). It is never written to the workspace, .git/config,
  settings.json, or logs.
  **A saved token is effectively plaintext: do not use this on shared
  machines, and keep its permissions minimal. Note also that traffic goes
  through a public proxy**
- SCM view: staged / changed / untracked / merge-conflict groups, badges,
  commit box, diff display, staging operations, branch display/switching
- First clone: adding `?initgitrepo=https://example.com/foo/bar.git` to
  the URL clones and opens that repository (https URLs only, no embedded
  credentials. Name collisions are avoided with a numeric suffix, never
  by overwriting)

### Google Drive integration

Sync is fixed to `workspace/gdrive` and below (not changeable in settings;
files outside `gdrive` are never synced). Connect from "Sign in to Google
Drive" in the bottom-left account menu, or the command
"code-static: Connect to Google Drive". Authentication happens in a popup
on a dedicated page (drive-auth), with the `drive.file` scope only
(accessing only the dedicated folder and Picker-selected files, never the
whole Drive). The token is stored in the browser, expires in about
1 hour, and is deleted on disconnect.
The dedicated folder name is `code-static.drive.folderName`
(default `code-static`).

- Saving is explicit by default; connecting alone uploads nothing.
  Run it from the large "Sync" button in the Source Control view
  (upload-only is on the dropdown side) or via command. Sync is
  bidirectional, including pulling Drive-side updates.
  Auto-save is available with `code-static.drive.autoSave`
  (off by default; interval `code-static.drive.autoSaveDebounceSeconds`)
- The SCM view groups conflicts, local changes, Drive-side updates, and
  unsynced files, with diff display and editor changed-line gutters.
  Changes on both sides get a line-level 3-way auto-merge attempt; only
  overlapping changes remain as conflicts, without being overwritten.
  Click to open the 3-way merge editor and resolve (taking the local or
  Drive side wholesale is also possible)
- On connect, sync, and listing, `workspace/gdrive` is created if missing,
  and a `.gdignore` (.gitignore-compatible) is created directly under it
  (if an old `workspace/.gdignore` exists, its contents are inherited and
  the old file is left in place). `.git` / `node_modules` /
  `__pycache__` are always excluded. Empty folders are not synced.
  Baselines from the old scheme (whole-workspace sync) are discarded and
  treated as a first sync, so deletions do not propagate to Drive
- Picker import (select existing files individually and copy them into
  `workspace/gdrive`) and a revision-history view (diff, restore,
  copy under a new name, pin retention) are supported.
  Native formats such as Google Docs are neither read nor written

### Dropbox integration

Syncs the whole Dropbox account (Full Dropbox) into
`workspace/dropbox` (fixed target, main only; not in the legacy
version). Full Dropbox access is used so folders shared by other
accounts can be edited; the sync scope itself is narrowed
explicitly with `.dbignore`. The Dropbox app name is `code-static`
and its app key is embedded; no setup is needed. code-static is not
affiliated with or endorsed by Dropbox, Inc. Connect
from the account menu ("Sign in to Dropbox") or the command
"code-static: Connect to Dropbox". Auth is OAuth 2.0 authorization
code + PKCE; the refresh token stays in the browser and is deleted
on disconnect. The Dropbox account name is shown while connected
(`account_info.read`).

- On first connect, every folder and file directly under the Dropbox
  root is written to `workspace/dropbox/.dbignore` as an exclusion.
  Initially nothing syncs except `.dbignore` itself; remove a line
  to sync that item. Root items added later on Dropbox are also
  appended to `.dbignore` as exclusions with a notification (they
  never start syncing silently)
- Explicit save is the default. Sync both ways from the Source
  Control "Sync" button or the command. `code-static.dropbox.autoSave`
  enables auto-save, `syncIntervalMinutes` periodic sync
- SCM view, gutter markers, history view, line-level 3-way
  auto-merge, and the merge editor match the Google Drive
  integration. `.git` / `node_modules` / `__pycache__` are always
  excluded. Empty folders are not synced. Uploads over 8 MiB use an
  upload session

### Preview hosting

The command "code-static: Serve Folder as Preview" (Ctrl+Alt+V) serves a
folder over HTTP, openable in an editor tab and at a new-tab URL.
index.html by default, relative-path resolution, 404 display, and
live reload on file change are supported.

- Default is the cross-origin variant: the file set is synced to the
  preview host in `code-static.preview.hostUrl`
  (default `https://code-static-prev-host.pages.dev/`), whose Service
  Worker serves it. Served content's JS runs as-is but cannot access the
  IDE origin (the workspace)
- Clearing the setting selects the same-origin variant: the IDE's SW
  intercepts and serves directly.
  **JavaScript execution in served content is denied by default**
  (blocked by CSP, with a warning and a link to the setting; only live
  reload passes, via nonce). While denied, display is also limited to
  the preview tab (iframe); it cannot be opened in a new tab, by direct
  URL, or embedded by an external site (403). To run JS, explicitly enable
  `code-static.preview.sameOrigin.allowScripts`. In that case the served
  content's JS runs on the same origin as the IDE and can access the
  workspace. For your own trusted code only. Serving is unavailable while
  the IDE tab is closed
- Links to preview URLs (`{hostUrl}preview/<id>/...` and same-origin
  `preview/<id>/...`, including Node http pseudo-server URLs) open in
  the preview tab iframe instead of a new browser tab (setting
  `code-static.preview.openLinksInIframe`, enabled by default).
  Ordinary web links and the tab's open-in-new-tab button are unchanged
- If the host cannot be reached, it asks whether to fall back to the
  same-origin variant. New-tab display of the cross-origin variant is
  capped at 700KB total. With either variant, anyone who knows the URL
  can view it, so do not serve folders containing secrets

### Collaborative editing

Yjs + y-webrtc. From the collaborative-editing view in the activity bar:
start/join and stop sharing, participant list, invite link, chat (with
unread indicator), and display-name setting. Workspace files sync in real
time (text at character granularity, binaries up to 256KB; large files
and .git/node_modules excluded; creation/deletion and remote cursors
supported).
Chat supports file attachments (up to 512KB) and sending the editor
selection.
Shared terminal: the host's shell I/O can be broadcast to all
participants (input permission is chosen at start: "view only (default,
recommended)" or "allow participant input").
Signaling uses y-webrtc's default public servers (replaceable via
`code-static.collab.signalingUrls`); data flows directly over WebRTC P2P.
**Security note: anyone who knows the room name (and password) can read
and write. Do not share folders containing secrets.
When joining, same-named files are overwritten with the other side's
contents. Terminal output is visible to all participants, and allowing
input lets others run commands in your workspace**

### Cache, offline, memory, CPU

There is a single Service Worker (`public/coi-serviceworker.js`) that
both retrofits cross-origin isolation and handles caching
(Chromium/Firefox get COEP credentialless, WebKit require-corp.
On first visit the page auto-reloads once to enable isolation).
The app shell is kept in a per-build cache, and CDN toolchains
(fixed-version URLs) in a separate cache-first cache, so tools used once
work on offline revisits too.
CDN fetches retry automatically, and fetched JS is verified against a
known SHA-256 before execution.
If a hashed asset 404 etc. is detected, a self-heal cleans the cache and
auto-reloads once; for manual recovery there is also
"code-static: Clear All Caches and Reload"
(OPFS/IndexedDB data such as the workspace is not deleted).
If the IDE itself will not start, the recovery page `recovery.html`,
which bypasses the Service Worker, can delete the workspace, settings,
extensions, git tokens, caches, Service Worker registration, etc.
item by item or all at once.

The assets needed to start offline can be fetched in bulk from the
command palette: "code-static: Download Offline Cache".
It covers all app assets, clang / clangd, Pyodide (including
pygame-ce and micropip), Pyright (including the typeshed stubs), Arduino (avr-gcc
assets, headers, examples), pdf.js and its auxiliary assets,
xz / fzstd / avr8js / wokwi, Java, tkinter, the PySide6 wheel,
blink-fork, the initial extra files, installed gallery Web
extensions, and the preview host — about 300-400MB in total.
Before running, it shows per-category fetched/missing counts and
sizes, free space, and persistence state for confirmation.
Already-fetched assets are not fetched again, so it also serves as
a status check. Progress and cancellation are supported, and on
completion it shows a breakdown and any failures. Deletion is done
with the existing "code-static: Clear All Caches and Reload".

Even after a bulk download, new pip / npm / apt installs, git,
Drive, Dropbox, collaborative editing, arbitrary Pyodide package
fetches, and external resources of previewed sites do not work
offline. After an app update, the shell portion must be fetched
again. Where persistence is not granted, the browser may evict
the cache under storage pressure.

Rough first-download sizes (gzip): app itself about 3.6MB,
HTML/CSS/JS/TS language assets about 5MB, clang about 30MB (about 104MB
expanded), Pyodide about 6.4MB, clangd about 17.3MB (with shared
sysroot), Pyright about 3.2MB, tkinter assets about 9.6MB, PySide6 wheel
about 13.4MB (only if native is enabled and imported), Java about 66.5MB
(only on first run).

Large Workers (clangd / Pyright / TS and HTML language servers / clang /
Pyodide) stay resident and their wasm memory does not shrink, so using
everything exceeds 1GB for Chrome as a whole (about 1.2GB is a guide if
everything is kept open). Idle large Workers are stopped to free memory
(setting `code-static.memory.idleShutdownMinutes`, default 10 minutes,
0 disables. They are not stopped while running, in a REPL, or while the
target tab is shown. Imported Python modules and REPL variables are lost).

High CPU for a few seconds right after opening a C file or on first
Python load is wasm background compilation (including optimizing
compilation), not clangd spinning. clangd's `-j=2` cap and Module cache
and the Python warm pool's serial preparation keep peaks down, but the
first compilation itself cannot be avoided.

## Use in education

The aim is something usable as-is for programming classes in schools.

- **No installation**: everything stays inside the browser sandbox, so no
  software installation or admin rights on the device are needed.
  Everyone can start in the same environment just by opening the URL
- **Works on iPads too**: runs in Chrome / Edge / Safari / Firefox, so
  GIGA-school devices and iPads can use the same materials and procedure
  (the current version requires SharedArrayBuffer; use the legacy version
  where unsupported. Arduino hardware upload and pyserial real ports are
  Chrome / Edge only)
- **No account, free**: usable with no registration or login.
  Data is stored in the browser (OPFS/IndexedDB) in principle, and
  workspace contents are not sent to a server (except features you
  explicitly use, such as collaborative editing, preview hosting,
  git push, and Drive sync)
- **Offline revisits**: after the first fetch, assets are cached by the
  Service Worker, so revisiting and running work even on an unstable
  classroom network (fetching not-yet-fetched toolchains or packages
  needs connectivity)
- **Many subjects in one environment**: C / C++, Python, Node.js,
  HTML/CSS/JS preview, Arduino (compile, upload, serial monitor/plotter,
  emulator), Linux ELF, and Java, without switching environments per
  class. Completion and diagnostics (clangd / Pyright) also run in the
  browser
- **Collaborative editing and git**: collaborative editing (shared
  cursors, chat, shared terminal) supports pair work and teacher
  walk-around guidance, and git integration leads into learning
  submission and history management.
  `?initgitrepo=` can distribute a course-material repository and have
  students open it directly

Notes for adoption:

- Whether it works under school filtering depends on how the hosting
  domains are categorized and whether each feature's endpoints pass.
  **Before adopting, verification on the actual school devices and school
  network is essential.** The current domains are the IDE
  `code-static.pages.dev`, preview `code-static-prev-host.pages.dev`, and
  apt proxy `code-static-apt-cors.aokpcgithub.workers.dev`
  (the emulator is built into the IDE and has no dedicated domain.
  The legacy `aokpc.github.io` and the old domain `staticode.f5.si`
  (root-only redirect to the current URL) also remain).
  There is no guarantee pages.dev / workers.dev will pass either, so ask
  the administrator for a category check / whitelist entry as needed.
  For the per-feature endpoint domain/path list (measured, marked
  required/optional), see [domains.md](domains.md)
  (for whitelist requests)
- Endpoint overview (traffic occurs only when a feature is used, and most
  of it is cached after the first fetch): toolchain CDNs
  (cdn.jsdelivr.net, unpkg.com), package fetching (registry.npmjs.org,
  PyPI, downloads.arduino.cc, open-vsx.org), git remotes (via
  cors.isomorphic-git.org), apt (Debian mirrors via the proxy),
  Google Drive (only if connected), collaborative editing (y-webrtc
  public signaling + WebRTC P2P; may fail to connect on networks where
  UDP is blocked)
- On shared devices, do not use persistent git-token storage.
  Changing the origin (domain) does not carry over in-browser data, so
  migration needs a backup such as a zip export or git push

## Development

```sh
git clone --recurse-submodules https://github.com/aokpc/code-static.git
# In an existing clone: git submodule update --init
npm install
npm run dev        # http://localhost:5173 (with COOP/COEP headers)
npm run typecheck
npm run check-i18n # checks ja/en catalog key and placeholder agreement
npm run test:avfs  # runtime tests (node --test)
npm run build      # outputs to dist/ (injects SW version / precache list)
npm run preview
```

Development environment: Node.js follows the Vite 8 / TypeScript 7
requirements (Node 20.19+ / 22.12+ as a guide). Dependencies are
version-pinned in package.json (the @codingame packages exactly).
When updating a toolchain, check the version and SHA-256 verification
value in `src/core/toolchain.ts` together.
The initial-files, avfs-files, and feature-docs zips are generated
deterministically by `scripts/build-*-zip.py`, and tests verify they
match the sources (catching forgotten regeneration).

Headless Chrome QA reaches real CDNs via the standard procedure in
`scripts/qa-browser.mjs` (relay proxy + ignoring certificate errors).
Check reachability with `node scripts/qa-cdn-smoke.mjs`.

## Deployment

### The IDE itself (Cloudflare Pages / GitHub Pages)

The current version is served from Cloudflare Pages
`code-static.pages.dev` (deployed on push to main); the legacy version
from GitHub Pages `aokpc.github.io/code-static/`. The legacy version is
served from the archive branch `legacy/github-io`, so pushing to main
alone does not change its contents (the main-side workflow checks out the
legacy branch and redeploys it). To fix the legacy version, commit and
push to `legacy/github-io`, then push to main or run the main-side
workflow manually to redeploy.
The new runtime (async-vfs) is main-only; the legacy version is a frozen
no-SAB build that takes in only shared bug fixes, individually.

- Cloudflare Pages: Workers & Pages → Pages → Connect to Git, connect the
  repository, production branch `main`, build command
  `npm run typecheck && npm run build`, output directory `dist`,
  environment variable `NODE_VERSION=24`
- GitHub Pages: Settings → Pages → Source set to "GitHub Actions";
  `.github/workflows/pages.yml` builds and deploys
  (`base: './'`, so it also works served from a project-site subpath)

COOP/COEP are not fixed to a single value via static headers; the
Service Worker adds them per browser (credentialless for
Chromium/Firefox, require-corp for WebKit). Building and deploying the
IDE itself does not need the submodule contents. The old domain
`staticode.f5.si` 301-redirects only its root to the current URL
(subdomains are not redirected).

### Preview host / apt proxy (submodules)

- `preview-host/` (aokpc/code-static-prev-host): served from Cloudflare
  Pages `code-static-prev-host.pages.dev`. See
  [preview-host/README.md](preview-host/README.md)
- `apt-proxy-worker/` (aokpc/code-static-apt-cors): a single-file
  Cloudflare Worker. Allowlist-based; relays only official mirrors.
  See [apt-proxy-worker/README.md](apt-proxy-worker/README.md)

To update a submodule, first commit and push to the submodule repository,
then commit the referenced commit in the main repository.

## Project layout

`src/` is layered by feature (core / shell / avfs / arduino / collab /
git / preview / deb / node / lsp / workers / i18n; only the entry point
`src/main.ts` sits at the top level).

- `src/main.ts` … bootstrap that decides the display language and loads
  the app
- `src/core/` … workbench initialization, virtual FS, folder mounting,
  initial workspace and initial files (initial-files), avfs-files zip
  extraction, built-in extension definitions, VSIX, upload, debug info,
  lightweight preset, cache deletion, CDN verification, single definition
  of toolchain URLs (toolchain.ts)
- `src/shell/` … the shell itself, runtime main-side code, pseudo-terminal
  (including line-redraw-core), SAB channels
- `src/avfs/` … the async-vfs runtime (VFS daemon, ProcessManager,
  Node/WASI/ELF/Python/clang/Java runtimes, Wayland display foundation,
  localhost sockets, guest stubs, Python shims)
- `src/workers/` … Arduino / emulator Workers
- `src/lsp/` … LSP client, VSCode API bridge, clangd / Pyright startup
- `src/git/` … shell git (including manual merge), SCM integration,
  host-bound tokens
- `src/preview/` … preview hosting implementation and UI
- `src/collab/` … collaborative editing (file sync, chat, shared terminal)
- `src/arduino/` … Arduino compile/upload, library management, examples,
  serial UI, emulator integration, diagram.json editor
- `src/deb/` … .deb installation (dpkg / apt, rootfs management)
- `src/node/` … the npm command and Node host delegation
- `src/i18n/` … message catalogs (messages.ja.ts / messages.en.ts)
- `src/sample-workspace/` … first-run seed files (README.md etc.)
- `docs/features/` … per-feature markdown (the source of the initial-files
  zip)
- `public/coi-serviceworker.js` … the Service Worker (COOP/COEP retrofit
  + PWA cache; version, precache list, toolchain URLs, and MIME table are
  injected at build time)
- `public/lsp/clangd.worker.js` … classic Worker that runs clangd.wasm
- `public/avfs-files/` / `public/feature-docs/` / `public/pyside6/` /
  `public/tkinter/` … same-origin distributed assets (zips, separately
  distributed packages)
- `preview-host/` / `apt-proxy-worker/` … Git submodules
- `deb-wasm-em/` … design and build instructions for user wasm
  commands (wasm-em / wasm32 .deb) plus examples (the
  uplatex-wasm / wcount-wasm .deb files, downloaded manually
  from GitHub)
- `scripts/` … zip / .deb generation, catalog checks, QA helpers,
  icon generation

The verification hook `window.__codeStatic` is not installed normally; it
is exposed only with `?testhook=1` in the URL or localStorage
`code-static.testHook`=`1`.

### Mobile version (lightweight)

There are two mobile versions to choose from: the lightweight
version (fast startup; browsing, editing, sync, and diagnostics even
without SAB) and the workbench version (all features, heavier, SAB
required). Both share the workspace, settings, extensions, and
tokens on the same origin, and each links to the other (with a save
prompt when there are unsaved changes). On a small screen the full
IDE shows a notice offering both, with the last-used one first; it
never redirects automatically.

https://code-static.pages.dev/mobile is the lightweight page for
small touch screens: files, a single editor, terminal, and display in a
bottom-tab layout, with 44px touch targets, software-keyboard height
tracking, and a terminal modifier row (Ctrl/Esc/Tab/arrows).
It shares the workspace and Drive/Dropbox tokens with the full IDE
(same origin), and reuses the same shell and runtimes
(Python / Node / C / ELF / Java / git / apt). Extensions, SCM, and
debugging are full-IDE only. Syntax highlighting uses a small
built-in tokenizer covering C/C++, Python, JS/TS, shell, JSON, and
HTML/CSS (by extension; unknown languages and files over 256 KB are
shown plain). Drive/Dropbox sync buttons and a conflict list
(keep local / keep remote) share the sync logic, tokens, and
baseline with the full IDE, with a lock against simultaneous sync;
the 3-way merge editor, history, and restore are full-IDE only.
Opening a .py/.pyi file lazily starts Pyright for diagnostics only
(list below the editor, tap to jump to the line, colored line
numbers; no completion/hover/definition/clangd), which stops after
3 minutes on a non-Python file and always uses default settings
(typeCheckingMode=standard). Editing a C/C++ file
(.c/.h/.cpp/.cc/.cxx/.hpp/.hh) dry-compiles it (syntax check only)
every 1 second after edits and shows syntax errors in the same
diagnostics list; the unsaved content is checked via a temp file in
the same directory (removed afterwards), never overwriting the real
file. The command is configurable via
`code-static.mobile.c.compileCommand` (`{file}` expands to the temp
file, `{dir}` to the real directory; default is plain clang,
`clang -fsyntax-only {file}`, clang++ for C++; empty disables it;
applies after reloading the mobile page). Enter keeps the current
line's indentation (one level deeper after an opening bracket or a
Python `:`), Backspace at the end of indentation deletes one level,
and Cmd/Ctrl+Z undoes while Cmd/Ctrl+Shift+Z and Ctrl+Y redo
(also available as editor header buttons). Without SharedArrayBuffer it runs
degraded (file browsing, editing, Drive/Dropbox sync, and Pyright
diagnostics only). There is no mobile version on the
legacy github.io site (different origin).

### Mobile version (workbench, full features)

https://code-static.pages.dev/mobile-workbench starts the VSCode
workbench itself in a mobile configuration (single editor group,
sidebar and panel initially hidden, minimap and breadcrumbs off,
larger fonts, activity and status bars hidden, and a bottom touch
bar). Highlighting, LSP (including completion, hover, and clangd),
SCM, extensions, and the Drive/Dropbox sync UI are the same as the
full IDE, at the cost of heavier startup and memory than the
lightweight version (/mobile): about 22 MB transferred and a
133-150 MB JS heap, versus about 8.3 MB and 43-45 MB. It was
confirmed usable on a real device on 2026-12-20 (device and browser
unspecified). The bottom bar's Light button switches to the
lightweight version, prompting to save unsaved changes first. Layout
state is kept in-page only and does not overwrite the full IDE layout.
Settings are shared, so explicit settings.json values win over the
mobile defaults. SharedArrayBuffer is required; there is no degraded
mode (use the lightweight version there). If both versions are open
at once they share the workspace, but editing the same file unsaved
in both means the later save wins; simultaneous Drive/Dropbox sync
is blocked by a lock.

## Limitations and unverified areas

- Target browsers are current Chrome / Edge / Firefox / Safari (assuming
  ES2022 or later, Service Worker, Cache Storage, IndexedDB, WebAssembly,
  and module Workers). The current version requires SharedArrayBuffer
  (cross-origin isolation); where unsupported it does not start and shows
  a screen pointing to the legacy version
- Additional per-feature requirements: opening folders = File System
  Access API (Chrome / Edge only), Arduino upload and pyserial real
  ports = WebSerial (same), collaborative editing = WebRTC
- Node extensions run on the current version only (the legacy version
  runs Web extensions only). Large Node extensions are too slow to be
  practically usable. Only the main vscode API surface is
  implemented; debug / tasks / scm / notebooks / authentication / chat /
  lm / tests etc. are not implemented (calling them raises a
  not-implemented error). Native modules (.node) do not work. Disabling
  a built-in extension takes effect on reload
- Runtimes see the whole shared FS (/home, /tmp, /mnt, rootfs overlay)
  directly. C produces wasm32 output only and cannot generate ELF.
  Node.js and shell compatibility have ceilings and are not fully
  compatible with the real thing
- External-change detection (/mnt) is polling-based, so it can lag up to
  3 seconds. Paths under .git / node_modules and beyond 5000 entries are
  excluded. Judged by mtime+size only
- LSP covers only the workspace and under /mnt. clangd's automatic
  compile_commands generation is based on the source list at startup, so
  Arduino files appearing later may require a restart
- No debugger, tasks.json, Remote SSH / Dev Containers, Settings Sync, or
  similar VSCode features. LaTeX is highlighting only; typesetting
  uses uplatex / dvipdfmx from the manually installed uplatex-wasm
  .deb (deb-wasm-em/examples/, standard package set included)
- Unverified areas: the whole IDE on real Safari hardware (parts of
  display, PySide6/QThread, initial-files generation migration, etc.),
  operations after changing the sync scope with a real Google Drive
  account, pyserial with real serial hardware, git pull conflicts against
  a real remote (the fetch+merge path shares code), the real-world flow
  for delete/modify conflicts (DU/UD), and full X clients such as GTK

## Libraries used

### Bundled (npm dependencies, included in dist)

| Library | Purpose | License |
|---|---|---|
| @codingame/monaco-vscode-api 41.0.0 and other @codingame packages | VSCode workbench, services, default extensions (including LaTeX), Japanese pack | MIT |
| @zenfs/core 3.0.0 / @zenfs/dom 1.4.0 | Virtual FS | LGPL-3.0-or-later |
| isomorphic-git 1.45.10 / buffer 6.0.3 | git | MIT |
| yjs 13.6 / y-webrtc 10.3 | Collaborative editing | MIT |
| acorn 8.15 / semver 7.8 | ESM specifier rewriting / npm semver resolution | MIT / ISC |
| esbuild-wasm 0.28.2 | TypeScript/JSX transpilation (lazy-loaded, wasm 14MB) | MIT |
| Vite 8.3.5 / TypeScript 7 (dev) | Build / type checking | MIT / Apache-2.0 |

### Fetched lazily from CDN / same origin (SW-cached)

| Asset | Purpose | License |
|---|---|---|
| YoWASP clang (jsDelivr) | clang/clang++, sysroot headers | Apache-2.0 (with LLVM exception) etc. |
| Pyodide 314.0.8 (jsDelivr) | Python execution, pip, pygame-ce 2.5.7 | MPL-2.0 |
| @decompme/clangd-wasm-core-small 23.1.5 (unpkg) | clangd | Apache-2.0 (with LLVM exception) |
| browser-basedpyright / basedpyright 1.40.2 (jsDelivr) | Pyright, typeshed | MIT |
| blink fork (same origin) | Linux ELF execution (x86-64) | ISC |
| OpenJDK 21 Zero (same origin, split placement) | Java execution, javac | GPL-2.0 (with Classpath exception) |
| Tcl/Tk 9.0.5 + Noto Sans CJK JP subset (same origin) | Upstream tkinter, Japanese font | Tcl/Tk license / OFL-1.1 |
| PySide6 6.12.1 (same origin, separately distributed, corresponding source alongside) | Qt (opt-in) | GPL-3.0-only |
| @horang-corp/avr-gcc-wasm 0.2.0 (jsDelivr) | avr-gcc / binutils | GPL-3.0 |
| Arduino core / avr-libc / Wire / SPI / Servo / LiquidCrystal / examples | Arduino assets | LGPL-2.1+ / BSD-family etc. |
| xz-decompress / fzstd (jsDelivr) | .deb extraction | MIT |
| pdfjs-dist 6.5.438 (jsDelivr) | PDF viewing (pdf.js) | Apache-2.0 |
| @wokwi/elements 1.9.2 (jsDelivr) | Part images in the diagram.json editor | MIT |
| avr8js 0.21.1 (jsDelivr) | Arduino emulator | MIT |
| Open VSX (open-vsx.org) | Extension gallery | Each extension's license |
| cors.isomorphic-git.org | Public CORS proxy for git remotes | — |

The old circuit emulator avr-circuit-emu (which used CircuitJS1) has been
retired and frozen; the emulator is now built into the IDE (avr8js).
No CircuitJS1-derived code exists in this repository.

## License

The original code is licensed under the MIT License (`LICENSE`).
Bundled and fetched third-party components remain under their own
licenses; see `THIRD_PARTY_NOTICES.md` for the list and obligations.
