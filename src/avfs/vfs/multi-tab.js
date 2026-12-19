// マルチタブ FS 共有（ホスト側、移行第7段階）。
// async-vfs-runtime src/vfs/multi-tab.js を移管し、staticode の
// デーモン規約（init/ready ハンドシェイク、mount-sysroot、
// mount-webaccess、protect、SAB attach）へ適応した。
//
// 背景（実測 2026-12-15）: OPFS sync access handle を所有する
// デーモン Worker がいる間、別タブから getFile で読むと旧
// スナップショットが返り、書き込みが見えない。sync handle 自体も
// 排他で開けない。したがって「各タブが自分のデーモンを持つ」方式
// では同一 FS を共有できない。
//
// 本モジュールはリーダータブを1つ選び、リーダーだけが VFS
// デーモン Worker を起動する。フォロワータブの attach
// （MessagePort / SAB 同期チャネル）と daemon メッセージは
// SharedWorker 経由でリーダータブへ転送され、リーダーの
// デーモンへ接続される。全タブが同一 FS 実体を共有する。
// SAB 同期チャネルは SharedWorker へ送れない（実測 2026-12-17:
// SAB を含むメッセージは Chrome で黙って落ちる）ため、
// フォロワータブでは同期チャネルを自タブのメインスレッドで
// 受け（serveSyncChannel は Atomics.waitAsync で回る）、
// AsyncFsClient 中継経由でリーダーのデーモンへ流す。昇格時は
// 自デーモンへ直接 attach し直す。
//
// リーダー選出と再選出:
// - Web Locks（navigator.locks）で排他ロックを保持したタブが
//   リーダーになる。リーダータブが閉じるとロックは自動解放され、
//   待機中フォロワーの1つが取得してデーモンを起動し直す
//   （OPFS 上のデータは引き継がれる。/tmp はデーモン起動時に
//   空になるため、交代で /tmp の内容は失われる）。
// - attachPort で渡されたポートは直接デーモンへ渡さず、ホスト内
//   中継（relay）を挟む。再選出時は中継先を新デーモンへ張り替える
//   ため、既存の AsyncFsClient はそのまま使い続けられる。
//   遷移中に未応答だった要求は EIO で失敗させる（再送はしない。
//   書き込みの二重実行を避けるため）。遷移中に送られた要求は
//   キューに溜めて新デーモン接続後に流す。watch 購読は中継先の
//   張り替えで切れるため、AsyncFsClient 側の再購読が必要
//   （clients.js が watch を保持して再送する場合はそちらに委ね、
//   本モジュールは保証しない）。
// - SAB 同期チャネルは attach を記録し、再選出時に新デーモンへ
//   張り直す。遷移時点で未応答（state=1）の同期要求は、応答欄へ
//   EIO を書いてゲストを起こす（旧デーモンが実行済みでも応答が
//   失われた場合は二重実行を避けるため再送しない。書き込みが
//   反映済みかどうかはゲストからは分からない）。
// - protect（実行中ファイル保護）と mount-webaccess（/mnt 実
//   フォルダ）は記録して新デーモンへ再生する。mount-sysroot は
//   tar バッファを転送済みで再生できないため、onLeaderChange で
//   呼び出し側（clang 資産キャッシュ）が無効化し、次回コンパイル
//   時に再マウントする。
// - SharedWorker / Web Locks が無い環境では単一タブ方式へ落ちる
//   （自タブがリーダーとしてデーモンを起動し、他タブはデーモン
//   所有ロックで EBUSY になる。第1.5段階の挙動）。
//
// 使い方:
//   const host = new MultiTabFsHost({
//     sharedWorkerUrl, createDaemonWorker: () => new Worker(...),
//     backend: 'opfs', onLeaderChange: ({role, info}) => {}
//   })
//   const { role, info } = await host.start()
//   host.attachPort(channel.port2, grants)
//   host.postDaemonMessage({ type: 'attach', sab, grants })
//   host.addDaemonListener((msg) => {}) // mounted 等の応答

import { serveSyncChannel } from './protocol.js'
import { AsyncFsClient } from './clients.js'

function transferOf(msg) {
  const binary = msg?.binary
  return binary instanceof Uint8Array && binary.byteOffset === 0 &&
    binary.buffer.byteLength === binary.byteLength ? [binary.buffer] : []
}

let tabSeq = 0

export class MultiTabFsHost {
  #sharedWorkerUrl
  #createDaemonWorker
  #backend
  #lockName
  #onLeaderChange
  #shared = null
  #daemon = null
  #relays = new Set()
  #sabAttaches = new Map() // sab -> {grants, relay|null}
  #protectedPaths = new Set()
  #webaccessMounts = new Map() // path -> handle
  #daemonListeners = new Set()
  #daemonPending = new Map() // id -> (msg) => void（自タブ発・他タブ発共通）
  #nextDaemonId = 1
  #tabId = `tab${++tabSeq}-${Math.random().toString(36).slice(2, 8)}`
  #releaseLock = null
  #stopped = false
  #started = false
  role = null // 'leader' | 'follower'
  info = null // デーモン ready 情報 {backend, requested, fallbackReason}
  shared = false // SharedWorker 共有が有効か（false は単一タブ方式）

  constructor({
    sharedWorkerUrl = null,
    createDaemonWorker,
    backend = 'opfs',
    lockName = 'code-static-home-leader',
    onLeaderChange = null
  }) {
    this.#sharedWorkerUrl = sharedWorkerUrl
    this.#createDaemonWorker = createDaemonWorker
    this.#backend = backend
    this.#lockName = lockName
    this.#onLeaderChange = onLeaderChange
  }

  async start() {
    const locks = globalThis.navigator?.locks
    if (this.#sharedWorkerUrl == null ||
        typeof SharedWorker === 'undefined' || locks == null) {
      // 単一タブ方式: 自タブがデーモンを所有する。他タブが所有中なら
      // デーモン側ロックで init-error（EBUSY）になる
      this.shared = false
      await this.#becomeLeader()
      return { role: this.role, info: this.info }
    }
    this.shared = true
    this.#shared = new SharedWorker(this.#sharedWorkerUrl, {
      type: 'module',
      name: 'code-static-fs'
    })
    const port = this.#shared.port
    port.addEventListener('message', (e) => this.#onSharedMessage(e))
    port.start()
    // リーダー情報の到着待ち（フォロワー確定時に使う）
    let resolveInfo
    const infoPromise = new Promise((resolve) => { resolveInfo = resolve })
    this.#infoWaiter = resolveInfo
    port.postMessage({ type: 'register' })
    this.role = await this.#electWithLocks(locks)
    if (this.role === 'follower') {
      // リーダーの ready 情報を待つ（リーダーが起動中の場合がある）
      this.info = await Promise.race([
        infoPromise,
        new Promise((_, reject) => setTimeout(
          () => reject(new Error('leader tab did not become ready')),
          60000))
      ])
      this.#connectRelays()
    }
    this.#started = true
    return { role: this.role, info: this.info }
  }

  #infoWaiter = null

  #onSharedMessage(e) {
    const msg = e.data
    if (msg.type === 'registered') {
      if (msg.leaderInfo != null) {
        this.info = msg.leaderInfo
        this.#infoWaiter?.(msg.leaderInfo)
      }
    } else if (msg.type === 'leader-changed') {
      const first = this.info == null
      this.info = msg.info
      this.#infoWaiter?.(msg.info)
      if (this.role === 'follower' && !first) {
        // 新リーダーへ中継・SAB・保護・/mnt を張り直す
        this.#reconnectAfterLeaderChange()
        this.#onLeaderChange?.({ role: this.role, info: this.info })
      }
    } else if (msg.type === 'forward-attach') {
      if (this.#daemon != null) {
        const attachPort = e.ports[0]
        this.#daemon.postMessage(
          { type: 'attach', port: attachPort, grants: msg.grants },
          [attachPort])
      }
    } else if (msg.type === 'forward-daemon-message') {
      // リーダーとして他タブの daemon メッセージを自デーモンへ流し、
      // 応答を SharedWorker 経由で元のタブへ戻す
      this.#sendToDaemon(msg.msg, (reply) => {
        this.#shared.port.postMessage(
          { type: 'daemon-reply', id: msg.id, msg: reply })
      }, msg.id)
    } else if (msg.type === 'daemon-reply') {
      const handler = this.#daemonPending.get(msg.id)
      this.#daemonPending.delete(msg.id)
      handler?.(msg.msg)
    }
  }

  // Web Locks で選出する。取得できればリーダー、できなければ
  // フォロワーとして待機列に入り、解放時に昇格する。
  #electWithLocks(locks) {
    return new Promise((resolveRole, rejectRole) => {
      let decided = false
      const hold = () => new Promise((resolve) => {
        this.#releaseLock = resolve
      })
      locks.request(this.#lockName, { ifAvailable: true }, async (lock) => {
        if (lock == null) {
          if (!decided) {
            decided = true
            this.role = 'follower'
            resolveRole('follower')
          }
          // 待機列: リーダー終了で取得できたら昇格する
          locks.request(this.#lockName, async () => {
            if (this.#stopped) return
            try {
              await this.#becomeLeader()
            } catch (err) {
              console.error('[code-static] leader promotion failed:', err)
              // ロックを保持したまま再試行はしない。次回リロードで回復する
            }
            await hold()
          }).catch(() => {})
          return
        }
        decided = true
        try {
          await this.#becomeLeader()
        } catch (err) {
          rejectRole(err)
          return
        }
        resolveRole('leader')
        await hold()
      }).catch((err) => {
        if (!decided) rejectRole(err)
      })
    })
  }

  async #becomeLeader() {
    const wasFollower = this.role === 'follower'
    this.role = 'leader'
    const daemon = this.#createDaemonWorker()
    this.#daemon = daemon
    daemon.addEventListener('message', (e) => this.#onDaemonMessage(e.data))
    this.info = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error('home filesystem daemon did not start'))
      }, 60000)
      const cleanup = () => {
        clearTimeout(timer)
        daemon.removeEventListener('message', onMessage)
        daemon.removeEventListener('error', onError)
      }
      const onMessage = (e) => {
        if (e.data.type === 'ready') {
          cleanup()
          resolve({
            backend: e.data.backend,
            requested: e.data.requested,
            fallbackReason: e.data.fallbackReason
          })
        } else if (e.data.type === 'init-error') {
          cleanup()
          const err = new Error(e.data.message ?? 'daemon init failed')
          err.code = e.data.code ?? 'EIO'
          reject(err)
        }
      }
      const onError = (e) => {
        cleanup()
        reject(new Error(`home filesystem daemon failed: ${e.message}`))
      }
      daemon.addEventListener('message', onMessage)
      daemon.addEventListener('error', onError)
      daemon.postMessage({ type: 'init', backend: this.#backend })
    }).catch((err) => {
      if (this.#daemon === daemon) this.#daemon = null
      daemon.terminate()
      throw err
    })
    // SharedWorker へリーダー交代を通知し、保留 attach を受ける
    this.#shared?.port.postMessage({ type: 'claim-leader', info: this.info })
    if (wasFollower) this.#reconnectAfterLeaderChange()
    else this.#connectRelays()
    if (this.#started || wasFollower) {
      this.#onLeaderChange?.({ role: this.role, info: this.info })
    }
  }

  #onDaemonMessage(msg) {
    if (msg == null || msg.type === 'ready') return
    if (msg.id != null) {
      const handler = this.#daemonPending.get(msg.id)
      this.#daemonPending.delete(msg.id)
      if (handler != null) {
        handler(msg)
        return
      }
    }
    for (const listener of [...this.#daemonListeners]) {
      try { listener(msg) } catch { /* リスナーの失敗で止めない */ }
    }
  }

  // リーダー交代後の張り直し（自タブ分）。未応答は EIO、記録済み
  // attach / 保護 / /mnt は新デーモン経路へ再生する。
  #reconnectAfterLeaderChange() {
    this.#connectRelays()
    for (const [sab, entry] of this.#sabAttaches) {
      if (this.role === 'leader') {
        // 自タブ中継（フォロワー時代）から自デーモン直接 attach へ。
        // 未応答の同期要求は EIO で起こしてから張り替える
        if (entry.stopServe != null) {
          entry.stopServe()
          entry.stopServe = null
          if (entry.clientRelay != null) {
            this.#closeRelay(entry.clientRelay)
            entry.clientRelay = null
          }
        }
        this.#failInFlightSyncCall(sab)
        this.#forwardDaemonMessage(
          {
            type: 'attach', sab, grants: entry.grants,
            attachId: entry.attachId
          },
          null)
      }
      // フォロワーのままなら自タブ中継が relay 張り替えで継続する
      // （未応答要求は relay 側 EIO が応答として返る）
    }
    if (this.#protectedPaths.size > 0) {
      this.#forwardDaemonMessage(
        { type: 'protect', paths: [...this.#protectedPaths] }, null)
    }
    for (const [path, handle] of this.#webaccessMounts) {
      this.#forwardDaemonMessage(
        { type: 'mount-webaccess', path, handle }, null)
    }
  }

  // SAB 同期チャネルの未応答要求（state=1）へ EIO 応答を書く。
  // ヘッダ配置は protocol.js と同じ: [state, reqJsonLen, reqBinLen,
  // resJsonLen, resBinLen, seq, -, -]、データは 32 バイト目から。
  #failInFlightSyncCall(sab) {
    try {
      const header = new Int32Array(sab, 0, 8)
      if (Atomics.load(header, 0) !== 1) return
      const json = new TextEncoder().encode(JSON.stringify({
        ok: false,
        error: { code: 'EIO', message: 'EIO: leader tab changed' }
      }))
      new Uint8Array(sab, 32, json.length).set(json)
      Atomics.store(header, 3, json.length)
      Atomics.store(header, 4, 0)
      Atomics.store(header, 0, 2)
      Atomics.notify(header, 0)
    } catch { /* SAB でない等は無視 */ }
  }

  /** MessagePort を共有 FS へ attach する（リーダー/フォロワー共通）。 */
  attachPort(port, grants) {
    const relay = {
      callerPort: port, grants, targetPort: null,
      queue: [], pendingIds: new Set(), closed: false,
      watches: new Map() // watchId -> watch 要求（張り替え時に再購読）
    }
    this.#relays.add(relay)
    port.addEventListener('message', (e) => {
      const msg = e.data
      if (msg?.op === 'watch') relay.watches.set(msg.args?.[2], msg)
      else if (msg?.op === 'unwatch') relay.watches.delete(msg.args?.[0])
      if (relay.targetPort != null) {
        if (msg?.id != null) relay.pendingIds.add(msg.id)
        relay.targetPort.postMessage(msg, transferOf(msg))
      } else {
        relay.queue.push(msg)
      }
    })
    port.start?.()
    port.unref?.() // Node テスト環境向け（ブラウザでは no-op）
    if (this.role != null) this.#connectRelay(relay)
    return relay
  }

  #closeRelay(relay) {
    if (relay == null || relay.closed) return
    relay.closed = true
    this.#relays.delete(relay)
    try { relay.targetPort?.close() } catch { /* 既に閉じている */ }
    relay.targetPort = null
  }

  #connectRelays() {
    for (const relay of this.#relays) this.#connectRelay(relay)
  }

  // 中継先を現在のデーモン経路へ張り替える。
  #connectRelay(relay) {
    if (relay.closed) return
    const reconnecting = relay.targetPort != null
    if (reconnecting) {
      // 旧経路の未応答要求は EIO で失敗させる（再送しない）
      for (const id of relay.pendingIds) {
        relay.callerPort.postMessage({
          id, ok: false,
          error: { code: 'EIO', message: 'EIO: leader tab changed' },
          binary: null
        })
      }
      relay.pendingIds.clear()
      try { relay.targetPort.close() } catch { /* 既に閉じている */ }
      relay.targetPort = null
    }
    const channel = new MessageChannel()
    relay.targetPort = channel.port1
    channel.port1.addEventListener('message', (e) => {
      const msg = e.data
      if (msg?.id != null) relay.pendingIds.delete(msg.id)
      relay.callerPort.postMessage(msg, transferOf(msg))
    })
    channel.port1.start()
    channel.port1.unref?.()
    channel.port2.unref?.()
    if (this.role === 'leader' && this.#daemon != null) {
      this.#daemon.postMessage(
        { type: 'attach', port: channel.port2, grants: relay.grants },
        [channel.port2])
    } else if (this.#shared != null) {
      this.#shared.port.postMessage(
        { type: 'attach', grants: relay.grants }, [channel.port2])
    } else {
      // デーモン未起動（単一タブ方式の起動中）。キューに溜める
      relay.queue.push({ __attachPending: true })
      relay.targetPort = null
      return
    }
    if (reconnecting) {
      // watch 購読を新セッションへ再送する。応答 id は負にして
      // 呼び出し側の未応答表と衝突させない（未知 id は無視される）
      for (const watchMsg of relay.watches.values()) {
        relay.targetPort.postMessage({ ...watchMsg, id: -watchMsg.id })
      }
    }
    for (const msg of relay.queue.splice(0)) {
      if (msg?.__attachPending) continue
      if (msg?.id != null) relay.pendingIds.add(msg.id)
      relay.targetPort.postMessage(msg, transferOf(msg))
    }
  }

  // フォロワータブで SAB 同期チャネルを自タブで受け、AsyncFsClient
  // 中継経由でリーダーのデーモンへ流す。grants はゲストのものを
  // そのまま使うため ACL はリーダー直接 attach と同じになる。
  #serveSabLocally(sab, entry) {
    const channel = new MessageChannel()
    entry.clientRelay = this.attachPort(channel.port2, entry.grants)
    const client = new AsyncFsClient(channel.port1, '/')
    entry.stopServe = serveSyncChannel(sab, async (request, binary) => {
      try {
        const { result, binary: resBin } = await client.callRaw(
          request.op, request.args, binary)
        return {
          json: { ok: true, result: result ?? null },
          binary: resBin ?? null
        }
      } catch (e) {
        return {
          json: {
            ok: false,
            error: {
              code: e?.code ?? 'EIO',
              message: String(e?.message ?? e)
            }
          },
          binary: null
        }
      }
    })
  }

  /**
   * daemon メッセージを送る（ProcessManager 等の daemonPort 互換）。
   * attach の port は中継を挟み、sab / protect / mount-webaccess は
   * 記録してリーダー交代時に再生する。応答（mounted 等）は
   * addDaemonListener のリスナーへ届く。
   */
  postDaemonMessage(msg, _transfer) {
    if (msg == null) return
    if (msg.type === 'attach') {
      let relay = null
      if (msg.port != null) relay = this.attachPort(msg.port, msg.grants)
      if (msg.sab != null) {
        // SAB は structured clone で同一性が失われるため、デーモン側の
        // detach 対応付け用に attachId を振る（再生時も同じ id を使う）
        const attachId = `${this.#tabId}:sab${this.#nextDaemonId++}`
        const entry = {
          grants: msg.grants, relay, attachId,
          stopServe: null, clientRelay: null
        }
        this.#sabAttaches.set(msg.sab, entry)
        if (this.role === 'leader' && this.#daemon != null) {
          this.#forwardDaemonMessage(
            { type: 'attach', sab: msg.sab, grants: msg.grants, attachId },
            null)
        } else {
          this.#serveSabLocally(msg.sab, entry)
        }
      }
      return
    }
    if (msg.type === 'detach') {
      const entry = this.#sabAttaches.get(msg.sab)
      this.#sabAttaches.delete(msg.sab)
      if (entry?.relay != null) this.#closeRelay(entry.relay)
      if (entry?.stopServe != null) {
        entry.stopServe()
        entry.stopServe = null
        if (entry.clientRelay != null) this.#closeRelay(entry.clientRelay)
      } else {
        this.#forwardDaemonMessage(
          { type: 'detach', sab: msg.sab, attachId: entry?.attachId }, null)
      }
      return
    }
    if (msg.type === 'protect') {
      for (const path of msg.paths ?? []) this.#protectedPaths.add(path)
    } else if (msg.type === 'unprotect') {
      for (const path of msg.paths ?? []) this.#protectedPaths.delete(path)
    } else if (msg.type === 'mount-webaccess') {
      this.#webaccessMounts.set(msg.path, msg.handle)
    } else if (msg.type === 'unmount-webaccess' || msg.type === 'unmount') {
      this.#webaccessMounts.delete(msg.path)
    }
    this.#forwardDaemonMessage(msg, (reply) => {
      for (const listener of [...this.#daemonListeners]) {
        try { listener(reply) } catch { /* 無視 */ }
      }
    })
  }

  // 現在のリーダー経路へ daemon メッセージを流す。
  // onReply は応答（mounted / daemon-error 等）で呼ばれる。
  // 応答が無いメッセージ（attach / protect 等）は onReply=null。
  #forwardDaemonMessage(msg, onReply) {
    if (this.role === 'leader' && this.#daemon != null) {
      this.#sendToDaemon(msg, onReply)
    } else if (this.#shared != null) {
      const id = onReply != null
        ? `${this.#tabId}:${this.#nextDaemonId++}`
        : null
      if (id != null) this.#daemonPending.set(id, onReply)
      const transfer = msg.tarBytes instanceof ArrayBuffer
        ? [msg.tarBytes]
        : []
      this.#shared.port.postMessage(
        { type: 'daemon-message', id, msg }, transfer)
    } else if (onReply != null) {
      onReply({
        type: 'daemon-error', for: msg.type, code: 'EAGAIN',
        message: 'daemon not ready'
      })
    }
  }

  // リーダーとして自デーモンへ送る。応答対応付けのため id を付ける
  // （デーモンは応答へ id をそのまま返す）。
  #sendToDaemon(msg, onReply, externalId = null) {
    if (this.#daemon == null) {
      onReply?.({
        type: 'daemon-error', for: msg.type, code: 'EAGAIN',
        message: 'daemon not ready'
      })
      return
    }
    let id = externalId
    if (onReply != null) {
      id ??= `${this.#tabId}:${this.#nextDaemonId++}`
      this.#daemonPending.set(id, onReply)
    }
    const transfer = msg.tarBytes instanceof ArrayBuffer
      ? [msg.tarBytes]
      : []
    this.#daemon.postMessage(
      id != null ? { ...msg, id } : msg, transfer)
  }

  addDaemonListener(listener) {
    this.#daemonListeners.add(listener)
  }

  removeDaemonListener(listener) {
    this.#daemonListeners.delete(listener)
  }

  /** ホストを終了する（ロック解放で他タブが昇格する）。 */
  stop() {
    this.#stopped = true
    for (const relay of [...this.#relays]) {
      this.#closeRelay(relay)
      try { relay.callerPort.close() } catch { /* noop */ }
    }
    this.#daemon?.terminate()
    this.#daemon = null
    this.#releaseLock?.()
    this.#releaseLock = null
    try { this.#shared?.port.close() } catch { /* noop */ }
  }
}
