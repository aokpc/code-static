# code-static

[日本語](README.md)

A vscode.dev-style static-page IDE that runs entirely in the browser.
Virtual shell / virtual FS / real-folder editing / C (clang) / Python /
Node.js / Linux ELF / Arduino / git / collaborative editing, with no
server of its own. See [DESIGN.md](DESIGN.md) for design details and

On 2026-12-19 the app was renamed from browser-ide to code-static,
including setting keys, extension IDs, and storage IDs. No migration
is performed: settings, connections, installed extensions, and home
data from the old name are reset and deleted on startup.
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
  (setting `code-static.locale`, default ja; on first launch only,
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
    `code-static.lsp.clangd.enabled` / `code-static.lsp.pyright.enabled`.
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
- Archives: opening a .vsix / .zip / .deb shows a simple one-button screen.
  A .vsix installs as an extension (web extensions only, with a trust
  confirmation), a .zip extracts into a `<name>_unzipped` folder next to the
  original file, and a .deb installs into the rootfs via dpkg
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
shell operations act on the same FS directly.

- `/home` … persisted in IndexedDB. The workspace lives at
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
  polling. Editor saves complete immediately and are synced to the real
  folder in the background (syncing/failed state is shown in the status
  bar; unsynced saves are retried on the next mount))
- Folder upload (webkitdirectory; works without File System Access,
  with progress, cancel, and collision confirmation)

### Shell

A pseudo-terminal, "code-static Shell": help / echo / printf / ls / cat /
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
highlighting; disable via NO_COLOR or `code-static.shell.color`).
`~/.bashrc` is loaded at startup and history is persisted.
Copy/paste: Cmd+C / Cmd+V (Mac), Ctrl+Shift+C/V.

### Runtimes

Each runtime lazy-loads in a dedicated Worker and runs on a snapshot of
the collection scope. The scope can be changed via
`code-static.fs.collectRoot`: `cwd` (default, under the current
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
`code-static.fs.collectMaxFiles` / `collectMaxTotalMB` /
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
  Not supported: real net sockets / dns / tls and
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
- **dpkg / apt**: `dpkg -i <file.deb>` extracts Debian/Ubuntu .deb
  packages (amd64/all, xz/zst/gz) into a persistent rootfs
  (`~/.local/rootfs`), making nano, jq, etc. runnable from PATH
  (TUIs included). `apt install <name>` auto-fetches through a
  Cloudflare Worker CORS proxy (submodule `apt-proxy-worker/`, default
  `https://code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian`, setting
  `code-static.apt.mirrorUrl`), with a SHA256 chain check from Release
  to the Packages index to the .deb (no PGP verification).
  Maintainer scripts are not run. Missing dependencies are reported
  with links. Example: after `apt install ghostscript`,
  `ps2pdf input.ps` converts to PDF (blink interpretation is slow;
  even one page can take tens of seconds)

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
  Creating a new sketch or example also generates an empty
  `diagram.json` containing only an Uno (never overwriting an existing
  one). `circuit.txt` (CircuitJS1 circuit text) is no longer used. Serial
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
  https://cors.isomorphic-git.org. Auth PATs are kept in session memory
  by default. Explicitly setting one via the command
  "code-static: Set Git HTTPS token" persists it in browser IndexedDB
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
or the command "code-static: Connect to Google Drive". Sign-in runs
in a dedicated auth page popup, and the scope is `drive.file` only
(access is limited to the dedicated folder and files you pick; the
rest of your Drive is never read). The token is stored in the
browser, expires after about an hour, and is deleted on disconnect.
The dedicated folder name is the `code-static.drive.folderName`
setting (default `code-static`).

- Saving is explicit by default; connecting alone uploads nothing.
  Use the large button in the Source Control view ("Upload (N)" when
  uploads are pending, otherwise "Sync") or the command. Sync is
  bidirectional, including pulling Drive-side updates. The
  `code-static.drive.autoSave` setting (off by default) enables
  automatic saving (interval:
  `code-static.drive.autoSaveDebounceSeconds`)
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

### Dropbox integration

Syncs the whole Dropbox account (Full Dropbox) into
`workspace/dropbox` (fixed target). Full Dropbox access is used so folders shared by other
accounts can be edited; the sync scope itself is narrowed
explicitly with `.dbignore`. The Dropbox app name is `code-static`
and its app key is embedded; no setup is needed. code-static is not
affiliated with or endorsed by Dropbox, Inc. Connect
from the account menu ("Sign in to Dropbox") or the command
"code-static: Connect to Dropbox". Auth is OAuth 2.0 authorization
code + PKCE; the refresh token stays in the browser and is deleted
on disconnect.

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


### Preview serving

The command "code-static: Preview folder" (Ctrl+Alt+V, or right-click
in Explorer) serves a folder over HTTP, viewable in an editor tab
(WebviewPanel) and via a new-tab URL. Default index.html, relative path
resolution, 404 page, and automatic change detection with live reload
(including creation/deletion). The serving engine (preview-server) and
UI (preview-ui) are separate extensions; disabling the UI does not stop
serving.

- Default is the cross-origin mode: files are synced to a preview host
  (setting `code-static.preview.hostUrl`, default
  `https://code-static-prev-host.pages.dev/`; submodule `preview-host/`) whose
  service worker serves them. Served JS cannot reach the IDE origin
  (the workspace). A Cloudflare Worker in front of the host adds
  COEP/CORP headers so it embeds under Safari too
- Clearing the setting selects same-origin mode: the IDE service worker
  intercepts and serves directly from ZenFS.
  **JavaScript execution in served content is refused by default**
  (blocked via CSP, with a warning and a link to settings; only live
  reload passes via nonce). While denied, display is also limited to
  the preview tab (iframe); it cannot be opened in a new tab, by direct
  URL, or embedded by an external site (403). To run JS, explicitly
  enable the setting
  `code-static.preview.sameOrigin.allowScripts`. Served JS then runs on
  the IDE origin and can reach the workspace, so only for your own
  trusted code. Serving stops while the IDE tab is closed
- If the host is unreachable, falling back to same-origin mode is
  offered. New-tab viewing in cross-origin mode is limited to 700 KB
  total. In both modes anyone with the URL can view the content, so do
  not serve folders containing secrets
- Links to preview URLs (`{hostUrl}preview/<id>/...` and same-origin
  `preview/<id>/...`, including Node http pseudo-server URLs) open in
  the preview tab iframe instead of a new browser tab (setting
  `code-static.preview.openLinksInIframe`, enabled by default).
  Ordinary web links and the tab's open-in-new-tab button are unchanged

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
(setting `code-static.collab.signalingUrls`); data flows directly over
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
"code-static: Clear all caches and reload" command also exists
(IndexedDB data such as the workspace is not deleted).
If the IDE itself fails to start, the recovery page `recovery.html`
(linked from the boot-error screen, or via the
"code-static: Open Recovery Page (Clear Storage)" command) bypasses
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
`code-static.memory.idleShutdownMinutes`, default 10, 0 disables;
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
`code-static.pages.dev`; the former version is on GitHub Pages at
`aokpc.github.io/code-static/`. Both deploy on pushes to main.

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

`window.__codeStatic` is exposed for verification (to be removed when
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
- OPFS migration (removing size limits and speeding up startup for
  large workspaces) is designed in [DESIGN.md](DESIGN.md) and frozen.
  The current IndexedDB approach is sufficient for ordinary use

## Libraries used

### Bundled (npm dependencies, included in dist)

| Library | Purpose | License |
|---|---|---|
| @codingame/monaco-vscode-api 41.0.0 and other @codingame packages | VSCode workbench, services, default extensions, Japanese pack | MIT |
| @zenfs/core 3.0.0 / @zenfs/dom 1.4.0 | Virtual FS | LGPL-3.0-or-later |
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

## License

The original code is licensed under the MIT License (`LICENSE`).
Bundled and fetched third-party components remain under their own
licenses; see `THIRD_PARTY_NOTICES.md` for the list and obligations.
