// Python (Pyodide) アダプタ: Emscripten FS のカスタムファイルシステム型として
// 同期FSクライアント (fsSync) をマウントする。
//
// 前提インターフェース (引数で受け取る。import はしない):
//   fsSync のメソッドはすべて同期。エラーは Error で .code が errno 文字列。
//   stat(path,{follow}) / lstat(path)
//     -> {ino,kind:'file'|'directory'|'symlink',size,mode,mtimeMs,ctimeMs,nlink,version}
//   readdir(path) -> [{name,kind,ino}]
//   open(path,flags{read,write,create,exclusive,truncate,append}) -> handle(number)
//   close(handle) / pread(handle,offset,length)->Uint8Array
//   pwrite(handle,offset,data)->number / read(handle,length) / write(handle,data)
//   seek(handle,offset,whence)->number / truncateHandle(handle,length)
//   fsync(handle) / fstat(handle)
//   mkdir / unlink / rmdir / rename(from,to) / link / symlink / readlink
//   chmod(path,mode) / utimes(path,atimeMs,mtimeMs)
//
// 構造は実物の Pyodide 314.0.8 (pyodide.asm.mjs) の MEMFS / NODEFS / PROXYFS を
// 確認して合わせた。詳細と未確認事項は docs/python-adapter.md を参照。
//
// 設計上の要点:
// - node_ops / stream_ops はファイル種別で分けず統一する (NODEFS 方式)。
//   Emscripten の lookupNode はノードを名前でキャッシュし再検証しないため、
//   他プロセスがファイル種別を変えても ops が古くならないよう統一が安全。
// - getattr は毎回 fsSync.lstat を引いて鮮度を保つ (サイズ・mode・時刻)。
// - stream の位置は Emscripten 側 (stream.position) が管理するので、
//   読み書きは pread / pwrite の位置指定で行い、fsSync.seek は使わない。
// - O_CREAT / O_TRUNC / O_EXCL は Emscripten の FS.open が処理する
//   (mknod / truncate 経由)。stream_ops.open に渡る flags からは除去済み。
// - dup は stream.shared の参照カウントで backend handle を共有する (NODEFS 方式)。
// - mmap はコピーベースの擬似実装 (NODEFS 方式)。msync 書き戻しは
//   mmap 時点のスナップショットとの差分ランだけを pwrite するため、
//   他プロセスが触っていないバイトへの外部変更は上書きしない。
//   ただし外部変更がマッピングへ見えることはない (読み取りは
//   ヒープ直接アクセスで、差し替えの機会が無い)。wasm ヒープ確保は
//   Emscripten Module (pyodide._module) の _emscripten_builtin_memalign +
//   HEAPU8 が必要で、FS オブジェクト単体からは届かない。そのため
//   createEmscriptenFsType の options.module で受け取り、
//   mountPyodideFs は pyodide._module を自動で渡す。確保できない環境では
//   stream_ops.mmap が ENODEV を投げる (従来動作)。書き戻しは msync /
//   munmap 経由の stream_ops.msync が pwrite する。MAP_PRIVATE は
//   Emscripten の doMsync が弾くため書き戻されない。詳細は
//   docs/python-adapter.md の mmap 節を参照。

// Emscripten (wasi-libc) の errno 番号。pyodide.asm.mjs の ERRNO_CODES から抽出。
const ERRNO_CODES = {
  EPERM: 63, ENOENT: 44, ESRCH: 71, EINTR: 27, EIO: 29, ENXIO: 60,
  E2BIG: 1, ENOEXEC: 45, EBADF: 8, ECHILD: 12, EAGAIN: 6, EWOULDBLOCK: 6,
  ENOMEM: 48, EACCES: 2, EFAULT: 21, EBUSY: 10, EEXIST: 20, EXDEV: 75,
  ENODEV: 43, ENOTDIR: 54, EISDIR: 31, EINVAL: 28, ENFILE: 41, EMFILE: 33,
  ENOTTY: 59, EFBIG: 22, ENOSPC: 51, ESPIPE: 70, EROFS: 69, EMLINK: 34,
  EPIPE: 64, ENAMETOOLONG: 37, ELOOP: 32, ENOSYS: 52, ENOTEMPTY: 55,
  EOPNOTSUPP: 138, ENOTSUP: 138, EOVERFLOW: 61, EDQUOT: 19, ESTALE: 72,
  ECANCELED: 11, ENOLCK: 46, EPROTO: 65, ETIMEDOUT: 73,
};

const S_IFMT = 0o170000;
const KIND_BITS = { file: 0o100000, directory: 0o040000, symlink: 0o120000 };

// Emscripten の open flags (FS.open / FS_modeStringToFlags で確認した値)。
const O_ACCMODE = 3;
const O_APPEND = 1024;

// mmap の flags / prot (Python mmap.MAP_* / PROT_* と同値、実測済み)。
const MAP_PRIVATE = 2;
// Emscripten の mmapAlloc と同じ確保単位 (PAGESIZE も 65536、実測済み)。
const MMAP_PAGE = 65536;
const MMAP_COPY_CHUNK = 1024 * 1024;

/**
 * mmap 用の wasm ヒープ確保経路を options から正規化する。
 * 受け付ける形:
 * - { module }: Emscripten Module (pyodide._module)。
 *   _emscripten_builtin_memalign(65536, size) で確保し、HEAPU8 へ書く。
 *   これは pyodide.asm.mjs 内の mmapAlloc と同じ確保方法で、
 *   {ptr, allocated:true} を返せば munmap 側が解放する。
 * - { mmapAlloc, heapU8, mmapFree? }: ホストが確保関数とヒープビューを
 *   直接渡す形。heapU8 は Uint8Array か、それを返す関数
 *   (メモリ成長でビューが差し替わるため関数が望ましい)。
 * どちらも無ければ null (mmap は ENODEV)。
 */
function resolveMmapHeap(options) {
  if (options == null) return null;
  if (typeof options.mmapAlloc === 'function' && options.heapU8 != null) {
    return {
      alloc: (size) => options.mmapAlloc(size),
      free: typeof options.mmapFree === 'function' ? options.mmapFree : null,
      heapU8: () => (typeof options.heapU8 === 'function'
        ? options.heapU8()
        : options.heapU8),
    };
  }
  const mod = options.module;
  if (mod != null && typeof mod._emscripten_builtin_memalign === 'function') {
    return {
      alloc: (size) => mod._emscripten_builtin_memalign(MMAP_PAGE, size),
      free: typeof mod._emscripten_builtin_free === 'function'
        ? (ptr) => mod._emscripten_builtin_free(ptr)
        : null,
      // HEAPU8 はメモリ成長のたびに Module 上で差し替わるため毎回読む。
      heapU8: () => mod.HEAPU8,
    };
  }
  return null;
}

/**
 * fsSync の stat 結果から Emscripten node.mode (種別ビット + 権限) を作る。
 * stat.mode が権限のみでも種別込みでも受け付ける。
 */
function modeFromStat(stat) {
  const perm = (stat.mode ?? 0o644) & 0o7777;
  const typeBits = (stat.mode ?? 0) & S_IFMT;
  return (typeBits !== 0 ? typeBits : (KIND_BITS[stat.kind] ?? KIND_BITS.file)) | perm;
}

/**
 * Emscripten FS 用のカスタムファイルシステム型を作る。
 * @param {object} FS pyodide.FS
 * @param {object} fsSync 同期FSクライアント (上記インターフェース)
 * @param {object} [options] mmap 用ヒープ経路。
 *   {module} (Emscripten Module = pyodide._module) か
 *   {mmapAlloc, heapU8, mmapFree?} のどちらか。省略時は mmap が
 *   ENODEV になる (FS 単体からは wasm ヒープへ届かないため)。
 * @returns {{mount:Function, createNode:Function, node_ops:object, stream_ops:object}}
 *   FS.mount(type, {root}, mountpoint) で使う。root は backend 上の
 *   対応パス (省略時は mountpoint そのもの)。
 */
export function createEmscriptenFsType(FS, fsSync, options = {}) {
  const mmapHeap = resolveMmapHeap(options);
  if (FS == null || typeof FS.createNode !== 'function' || typeof FS.ErrnoError !== 'function') {
    throw new TypeError('createEmscriptenFsType: FS (pyodide.FS) が必要です');
  }
  if (fsSync == null || typeof fsSync.lstat !== 'function' || typeof fsSync.open !== 'function') {
    throw new TypeError('createEmscriptenFsType: fsSync が必要です');
  }

  const errnoError = (code) => new FS.ErrnoError(ERRNO_CODES[code] ?? ERRNO_CODES.EIO);

  // mmap の差分書き戻し用レジストリ。munmap のフックが無いため
  // 件数上限で古いものから捨てる (捨てた分は全量書き戻しに戻る)。
  const mmapRegistry = []

  // fsSync の例外 (Error + .code) を ErrnoError へ変換して投げ直す。
  // 既に ErrnoError のものと、code の無い例外はそのまま通す (PROXYFS 方式)。
  function wrap(fn) {
    try {
      return fn();
    } catch (e) {
      if (e != null && e.name === 'ErrnoError') throw e;
      if (e != null && typeof e.code === 'string' && e.code in ERRNO_CODES) {
        throw errnoError(e.code);
      }
      throw e;
    }
  }

  // ノードから backend 上の絶対パスを復元する。
  // FS.getPath はマウントルートで mountpoint を返すため、
  // opts.root が mountpoint と異なる場合は接頭辞を差し替える。
  function realPath(node) {
    const guestPath = FS.getPath(node);
    const mount = node.mount;
    const root = mount?.opts?.root;
    const mountpoint = mount?.mountpoint;
    if (root == null || mountpoint == null || root === mountpoint) return guestPath;
    if (guestPath === mountpoint) return root;
    if (guestPath.startsWith(`${mountpoint}/`)) {
      return root + guestPath.slice(mountpoint.length);
    }
    return guestPath;
  }

  function joinPath(dirPath, name) {
    return dirPath === '/' ? `/${name}` : `${dirPath}/${name}`;
  }

  function attrFromStat(stat, node) {
    const size = stat.kind === 'directory' ? 4096 : (stat.size ?? 0);
    return {
      dev: 1,
      ino: stat.ino ?? node.id,
      mode: modeFromStat(stat),
      nlink: stat.nlink ?? 1,
      uid: 0,
      gid: 0,
      rdev: 0,
      size,
      atime: new Date(stat.mtimeMs ?? Date.now()),
      mtime: new Date(stat.mtimeMs ?? Date.now()),
      ctime: new Date(stat.ctimeMs ?? stat.mtimeMs ?? Date.now()),
      blksize: 4096,
      blocks: Math.ceil(size / 4096),
    };
  }

  // getattr の鮮度維持: backend の現在値で node 側のキャッシュも更新する。
  function refreshNode(node, stat) {
    node.mode = modeFromStat(stat);
    node.atime = stat.mtimeMs ?? node.atime;
    node.mtime = stat.mtimeMs ?? node.mtime;
    node.ctime = stat.ctimeMs ?? stat.mtimeMs ?? node.ctime;
    node.avfsIno = stat.ino;
    node.avfsVersion = stat.version;
  }

  function createNode(parent, name, mode, dev = 0) {
    if (!FS.isDir(mode) && !FS.isFile(mode) && !FS.isLink(mode)) {
      throw errnoError('EINVAL');
    }
    const node = FS.createNode(parent, name, mode, dev);
    node.node_ops = type.node_ops;
    node.stream_ops = type.stream_ops;
    return node;
  }

  // setattr 共通処理。path は backend パス、handle があれば truncate に使う。
  function applySetattr(path, handle, node, attr) {
    wrap(() => {
      if (attr.mode != null) {
        if (attr.dontFollow) throw errnoError('ENOSYS');
        fsSync.chmod(path, attr.mode & 0o7777);
        node.mode = (node.mode & S_IFMT) | (attr.mode & 0o7777);
      }
      if (attr.atime != null || attr.mtime != null) {
        const toMs = (v) => (v instanceof Date ? v.getTime() : Number(v));
        const atime = attr.atime != null ? toMs(attr.atime) : toMs(attr.mtime);
        const mtime = attr.mtime != null ? toMs(attr.mtime) : toMs(attr.atime);
        fsSync.utimes(path, atime, mtime);
      }
      if (attr.size != null) {
        if (handle != null) {
          fsSync.truncateHandle(handle, attr.size);
        } else {
          // パス単位 truncate が無いインターフェースのため handle 経由で行う。
          const h = fsSync.open(path, { read: false, write: true });
          try {
            fsSync.truncateHandle(h, attr.size);
          } finally {
            fsSync.close(h);
          }
        }
      }
    });
  }

  const type = {
    // wasm ヒープ確保経路があるか (無ければ mmap は ENODEV)。
    canMmap: mmapHeap != null,

    mount(mount) {
      const root = mount.opts?.root ?? mount.mountpoint ?? '/';
      const stat = wrap(() => fsSync.lstat(root));
      if (stat.kind !== 'directory') throw errnoError('ENOTDIR');
      const node = createNode(null, '/', modeFromStat(stat), 0);
      refreshNode(node, stat);
      return node;
    },

    createNode,

    node_ops: {
      getattr(node) {
        const stat = wrap(() => fsSync.lstat(realPath(node)));
        refreshNode(node, stat);
        return attrFromStat(stat, node);
      },

      setattr(node, attr) {
        applySetattr(realPath(node), null, node, attr);
      },

      lookup(parent, name) {
        const path = joinPath(realPath(parent), name);
        const stat = wrap(() => fsSync.lstat(path));
        const node = createNode(parent, name, modeFromStat(stat), 0);
        refreshNode(node, stat);
        return node;
      },

      mknod(parent, name, mode, dev) {
        const path = joinPath(realPath(parent), name);
        wrap(() => {
          if (FS.isDir(mode)) {
            fsSync.mkdir(path);
          } else if (FS.isFile(mode)) {
            try {
              const h = fsSync.open(path, {
                read: false, write: true, create: true, exclusive: true,
              });
              fsSync.close(h);
            } catch (e) {
              // 作成競合: lookup 時点では無かったが、他プロセスが先に作った。
              // FS.open の O_CREAT（open('a')/'w' 等）は既存ファイルを開く
              // 意味論なので、既存が通常ファイルなら成功として扱う。
              // mknod には O_EXCL の有無が渡らないため、競合窓内での
              // open('x') は EEXIST にならず開いてしまう（lookup で
              // 見えている既存ファイルへの open('x') は FS.open 側で
              // EEXIST になる）。既存がディレクトリ等なら EEXIST のまま。
              if (e?.code !== 'EEXIST') throw e;
              let stat;
              try { stat = fsSync.lstat(path); } catch { throw e; }
              if (stat.kind !== 'file') throw e;
              return;
            }
            const perm = mode & 0o7777;
            if (perm !== 0) fsSync.chmod(path, perm);
          } else {
            throw errnoError('EPERM');
          }
        });
        const node = createNode(parent, name, mode, dev);
        return node;
      },

      rename(oldNode, newDir, newName) {
        const oldPath = realPath(oldNode);
        const newPath = joinPath(realPath(newDir), newName);
        // 上書き先のキャッシュ済みノードを外す (MEMFS.rename と同じ処理)。
        // 外し忘れると lookupNode が消えたはずの旧ノードを返し続ける。
        try {
          const existing = FS.lookupNode(newDir, newName);
          if (existing !== oldNode) FS.hashRemoveNode(existing);
        } catch {
          // 無ければそのまま
        }
        wrap(() => fsSync.rename(oldPath, newPath));
        oldNode.name = newName;
        // parent の差し替えと hash の付け直しは FS.rename 側が行う。
      },

      unlink(parent, name) {
        wrap(() => fsSync.unlink(joinPath(realPath(parent), name)));
      },

      rmdir(parent, name) {
        wrap(() => fsSync.rmdir(joinPath(realPath(parent), name)));
      },

      readdir(node) {
        const entries = wrap(() => fsSync.readdir(realPath(node)));
        return ['.', '..', ...entries.map((e) => (typeof e === 'string' ? e : e.name))];
      },

      symlink(parent, newName, oldPath) {
        wrap(() => fsSync.symlink(oldPath, joinPath(realPath(parent), newName)));
        return createNode(parent, newName, KIND_BITS.symlink | 0o777, 0);
      },

      readlink(node) {
        if (!FS.isLink(node.mode)) throw errnoError('EINVAL');
        return wrap(() => fsSync.readlink(realPath(node)));
      },

      statfs() {
        return {
          bsize: 4096, frsize: 4096,
          blocks: 1024 * 1024, bfree: 512 * 1024, bavail: 512 * 1024,
          files: 1024 * 1024, ffree: 512 * 1024,
          fsid: 1, flag: 0, namelen: 255,
        };
      },
    },

    stream_ops: {
      open(stream) {
        stream.shared.refcount = 1;
        stream.shared.avfsHandle = null;
        if (FS.isDir(stream.node.mode)) {
          // ディレクトリは readdir / getdents 用。backend handle は開かない
          // (fsSync.open がディレクトリを受け付けるかは未規定のため)。
          return;
        }
        const access = stream.flags & O_ACCMODE;
        const handle = wrap(() => fsSync.open(realPath(stream.node), {
          read: access !== 1,
          write: access !== 0,
          append: (stream.flags & O_APPEND) !== 0,
        }));
        stream.shared.avfsHandle = handle;
      },

      close(stream) {
        if (stream.shared.avfsHandle != null && --stream.shared.refcount === 0) {
          const handle = stream.shared.avfsHandle;
          stream.shared.avfsHandle = null;
          wrap(() => fsSync.close(handle));
        }
      },

      dup(stream) {
        stream.shared.refcount = (stream.shared.refcount ?? 1) + 1;
      },

      read(stream, buffer, offset, length, position) {
        const handle = stream.shared.avfsHandle;
        if (handle == null) throw errnoError('EBADF');
        const data = wrap(() => fsSync.pread(handle, position, length));
        const n = Math.min(data.length, length);
        if (n > 0) buffer.set(data.subarray(0, n), offset);
        return n;
      },

      write(stream, buffer, offset, length, position) {
        const handle = stream.shared.avfsHandle;
        if (handle == null) throw errnoError('EBADF');
        if (length === 0) return 0;
        // buffer は wasm ヒープのビューであり得る。fsSync 側は同期コピー前提。
        const chunk = buffer.subarray(offset, offset + length);
        return wrap(() => fsSync.pwrite(handle, position, chunk));
      },

      llseek(stream, offset, whence) {
        let position = offset;
        if (whence === 1) {
          position += stream.position;
        } else if (whence === 2) {
          const handle = stream.shared.avfsHandle;
          const stat = wrap(() => (handle != null
            ? fsSync.fstat(handle)
            : fsSync.lstat(realPath(stream.node))));
          position += stat.size ?? 0;
        } else if (whence !== 0) {
          throw errnoError('EINVAL');
        }
        if (position < 0) throw errnoError('EINVAL');
        return position;
      },

      getattr(stream) {
        const handle = stream.shared.avfsHandle;
        if (handle == null) return type.node_ops.getattr(stream.node);
        const stat = wrap(() => fsSync.fstat(handle));
        refreshNode(stream.node, stat);
        return attrFromStat(stat, stream.node);
      },

      setattr(stream, attr) {
        applySetattr(
          realPath(stream.node),
          stream.shared.avfsHandle,
          stream.node,
          attr,
        );
      },

      fsync(stream) {
        const handle = stream.shared.avfsHandle;
        if (handle != null) wrap(() => fsSync.fsync(handle));
        return 0;
      },

      allocate(stream, offset, length) {
        const handle = stream.shared.avfsHandle;
        if (handle == null) throw errnoError('EBADF');
        wrap(() => {
          const stat = fsSync.fstat(handle);
          if ((stat.size ?? 0) < offset + length) {
            fsSync.truncateHandle(handle, offset + length);
          }
        });
      },

      // コピーベース擬似 mmap (NODEFS.stream_ops.mmap と同じ形)。
      // FS.mmap(stream, length, position, prot, flags) から呼ばれ、
      // {ptr, allocated} を返す。prot / flags の可否判定
      // (PROT_WRITE + MAP_SHARED には O_RDWR が要る等) は FS.mmap 側が
      // 行うため、ここでは確保とファイル内容のコピーだけを行う。
      // length がファイル残量を超える分はゼロ埋めになる
      // (Python の mmap.mmap は事前に ValueError で弾くが、C の mmap や
      // FS.mmap 直接呼び出しでは到達し得る。NODEFS / MEMFS と同じ)。
      mmap(stream, length, position, prot, flags) {
        if (!FS.isFile(stream.node.mode)) throw errnoError('ENODEV');
        const handle = stream.shared.avfsHandle;
        if (handle == null) throw errnoError('EBADF');
        if (!Number.isSafeInteger(length) || length <= 0
          || !Number.isSafeInteger(position) || position < 0) {
          throw errnoError('EINVAL');
        }
        if (mmapHeap == null) throw errnoError('ENODEV');
        // mmapAlloc と同じく 65536 単位へ切り上げて確保する。
        // allocated:true で返した領域は munmap 側が解放する。
        const aligned = Math.ceil(length / MMAP_PAGE) * MMAP_PAGE;
        const ptr = mmapHeap.alloc(aligned);
        if (!ptr) throw errnoError('ENOMEM');
        try {
          // 確保でメモリが成長し得るため、ビューは確保後に取り直す。
          let heap = mmapHeap.heapU8();
          if (heap == null || heap.length < ptr + length) {
            throw errnoError('ENOMEM');
          }
          heap.fill(0, ptr, ptr + aligned);
          let done = 0;
          while (done < length) {
            const want = Math.min(MMAP_COPY_CHUNK, length - done);
            const data = wrap(() => fsSync.pread(handle, position + done, want));
            if (data == null || data.length === 0) break; // EOF: 残りはゼロ
            const n = Math.min(data.length, want);
            heap = mmapHeap.heapU8();
            heap.set(data.subarray(0, n), ptr + done);
            done += n;
          }
        } catch (e) {
          // コピー失敗時は確保分を漏らさない。
          try { mmapHeap.free?.(ptr); } catch { /* 解放失敗は元の例外を優先 */ }
          throw e;
        }
        // 差分書き戻し用に mmap 時点の内容を保持する。
        // 同じ ptr の再利用 (munmap 後の再 mmap) は古い登録を置き換える。
        for (let i = mmapRegistry.length - 1; i >= 0; i--) {
          if (mmapRegistry[i].ptr === ptr) mmapRegistry.splice(i, 1);
        }
        mmapRegistry.push({
          ptr, shared: stream.shared, position, length,
          original: mmapHeap.heapU8().slice(ptr, ptr + length)
        });
        if (mmapRegistry.length > 64) mmapRegistry.shift();
        return { ptr, allocated: true };
      },

      // msync / munmap からの書き戻し。buffer は doMsync が
      // HEAPU8.slice したコピーで、offset はファイル内位置。
      // MAP_PRIVATE は通常 doMsync が先に弾くが、FS.msync 直接呼び出し
      // でも書き戻さないようここでも守る。
      msync(stream, buffer, offset, length, mmapFlags) {
        if ((mmapFlags & MAP_PRIVATE) !== 0) return 0;
        const handle = stream.shared.avfsHandle;
        if (handle == null) return 0;
        const total = Math.min(length, buffer?.length ?? 0);
        const writeRun = (at, bytes) => {
          let done = 0;
          while (done < bytes.length) {
            const n = fsSync.pwrite(
              handle, at + done, bytes.subarray(done));
            if (n == null) break; // 戻り値なし実装は全量書けたとみなす
            if (n <= 0) throw errnoError('EIO');
            done += n;
          }
        };
        wrap(() => {
          // mmap 時点スナップショットがあれば差分ランだけ書く。
          // 他プロセスが変更した未変更バイトを上書きしないため。
          const mapping = [...mmapRegistry].reverse().find((m) =>
            m.shared === stream.shared &&
            offset >= m.position && offset < m.position + m.length);
          if (mapping == null) {
            writeRun(offset, buffer.subarray(0, total));
            return;
          }
          const base = offset - mapping.position;
          const span = Math.min(total, mapping.length - base);
          let runStart = -1;
          for (let i = 0; i <= span; i++) {
            const changed = i < span &&
              buffer[i] !== mapping.original[base + i];
            if (changed && runStart < 0) runStart = i;
            if (!changed && runStart >= 0) {
              writeRun(offset + runStart, buffer.subarray(runStart, i));
              runStart = -1;
            }
          }
          if (span < total) {
            // マッピング範囲外は従来どおり全量書く
            writeRun(offset + span, buffer.subarray(span, total));
          }
          mapping.original.set(buffer.subarray(0, span), base);
        });
        return 0;
      },
    },
  };

  return type;
}

/**
 * Pyodide FS へカスタム FS 型を登録できるか調べる。
 * canMmap は pyodide._module 経由で wasm ヒープ確保
 * (_emscripten_builtin_memalign + HEAPU8) へ届くかどうか。
 * @returns {{available:boolean, version:string|null, filesystems:string[],
 *   canRegister:boolean, hasMount:boolean, hasCreateNode:boolean,
 *   hasErrnoError:boolean, canMmap:boolean, reason?:string}}
 */
export function probePyodideFs(pyodide) {
  const FS = pyodide?.FS;
  const mod = pyodide?._module;
  const canMmap = mod != null
    && typeof mod._emscripten_builtin_memalign === 'function'
    && mod.HEAPU8 instanceof Uint8Array;
  if (FS == null) {
    return {
      available: false, version: pyodide?.version ?? null, filesystems: [],
      canRegister: false, hasMount: false, hasCreateNode: false,
      hasErrnoError: false, canMmap, reason: 'pyodide.FS がありません',
    };
  }
  let canRegister = false;
  let reason;
  try {
    const probeName = '__avfs_probe__';
    FS.filesystems[probeName] = { mount: () => null };
    canRegister = FS.filesystems[probeName] != null;
    delete FS.filesystems[probeName];
  } catch (e) {
    reason = `FS.filesystems へ登録できません: ${e?.message ?? e}`;
  }
  return {
    available: true,
    version: pyodide.version ?? null,
    filesystems: Object.keys(FS.filesystems ?? {}),
    canRegister,
    hasMount: typeof FS.mount === 'function',
    hasCreateNode: typeof FS.createNode === 'function',
    hasErrnoError: typeof FS.ErrnoError === 'function',
    canMmap,
    ...(reason != null ? { reason } : {}),
  };
}

/**
 * fsSync を Pyodide FS の指定パスへマウントする。
 * @param {object} pyodide loadPyodide の戻り値
 * @param {object} fsSync 同期FSクライアント
 * @param {Array<{path:string, root?:string}>} [mounts]
 *   path: ゲスト側マウント先。root: backend 上の対応パス (既定 path と同じ)。
 * @param {{name?:string, module?:object, mmapAlloc?:Function,
 *   heapU8?:Uint8Array|Function, mmapFree?:Function}} [options]
 *   name: FS.filesystems への登録名 (既定 'AVFS')。
 *   mmap 用ヒープ経路は省略時に pyodide._module を自動で使う。
 * @returns {{type:object, mounted:string[], canMmap:boolean}}
 */
export function mountPyodideFs(
  pyodide,
  fsSync,
  mounts = [{ path: '/home' }, { path: '/tmp' }],
  options = {},
) {
  const FS = pyodide?.FS;
  if (FS == null) throw new TypeError('mountPyodideFs: pyodide.FS がありません');
  const probe = probePyodideFs(pyodide);
  if (!probe.canRegister || !probe.hasMount) {
    throw new Error(
      `mountPyodideFs: カスタムFSを登録できません (${probe.reason ?? 'mount 不可'})`,
    );
  }
  const type = createEmscriptenFsType(FS, fsSync, {
    module: options.module ?? pyodide._module,
    mmapAlloc: options.mmapAlloc,
    heapU8: options.heapU8,
    mmapFree: options.mmapFree,
  });
  const name = options.name ?? 'AVFS';
  FS.filesystems[name] = type;

  const mounted = [];
  for (const mount of mounts) {
    const path = mount.path;
    // マウント先ディレクトリを用意する (既存ならそのまま)。
    try {
      FS.mkdirTree(path);
    } catch {
      // 既に存在する等。mount 側のエラーで判定する
    }
    FS.mount(type, { root: mount.root ?? path }, path);
    mounted.push(path);
  }
  return { type, mounted, canMmap: type.canMmap };
}

/** mountPyodideFs で張ったマウントを外す。 */
export function unmountPyodideFs(pyodide, path) {
  pyodide.FS.unmount(path);
}
