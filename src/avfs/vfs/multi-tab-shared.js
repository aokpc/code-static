// マルチタブ共有用 SharedWorker（移行第7段階）。
// async-vfs-runtime src/vfs/multi-tab-shared.js を移管し、
// daemon メッセージ転送（SAB attach / mount-sysroot /
// mount-webaccess / protect 等）とリーダー情報の配布を追加した。
//
// リーダータブ（VFS デーモン Worker の所有者）へ、フォロワータブ
// からの attach（MessagePort）と daemon メッセージを転送する。
// 全タブが同一 FS 実体を共有する（OPFS sync handle の所有者は
// リーダーのデーモン1つ）。
//
// リーダー選出はホスト側の Web Locks（multi-tab.js）。ロックを
// 取得したタブがデーモン起動後に 'claim-leader' を送り、ここでは
// leaderPort を差し替えて保留中 attach / daemon メッセージを流し、
// 全タブへ 'leader-changed' を配布する。リーダータブが閉じると
// ロックが解放され、待機中フォロワーが取得して claim する
// （再選出）。旧リーダーの port は閉じてもここでは検知できない
// ため、交代は新リーダーの claim で初めて分かる。その間の要求は
// 旧経路へ送られて応答が無く、交代時にホスト側で EIO になる。
//
// daemon メッセージの応答は id で対応付ける。id はタブごとに
// 一意（ホストが tabId を前置する）。応答待ちの対応表はここで持ち、
// リーダーが返した 'daemon-reply' を元のタブへ戻す。

let leaderPort = null
let leaderInfo = null
const ports = new Set()
const pendingAttach = []
const pendingDaemon = []
const replyTargets = new Map() // id -> port

function transferablesOf(msg) {
  const out = []
  if (msg?.tarBytes instanceof ArrayBuffer) out.push(msg.tarBytes)
  return out
}

function flushPending() {
  if (leaderPort == null) return
  for (const item of pendingAttach.splice(0)) {
    leaderPort.postMessage(
      { type: 'forward-attach', grants: item.grants }, [item.port])
  }
  for (const item of pendingDaemon.splice(0)) {
    leaderPort.postMessage(
      { type: 'forward-daemon-message', id: item.id, msg: item.msg },
      transferablesOf(item.msg))
  }
}

function claimLeader(port, info) {
  leaderPort = port
  leaderInfo = info ?? null
  flushPending()
  for (const p of ports) {
    if (p !== port) p.postMessage({ type: 'leader-changed', info: leaderInfo })
  }
}

self.addEventListener('connect', (event) => {
  const port = event.ports[0]
  ports.add(port)
  port.addEventListener('message', (e) => {
    const msg = e.data
    if (msg.type === 'register') {
      port.postMessage({
        type: 'registered',
        leaderInfo: leaderPort != null && leaderPort !== port
          ? leaderInfo
          : null
      })
    } else if (msg.type === 'claim-leader') {
      claimLeader(port, msg.info)
    } else if (msg.type === 'attach') {
      const item = { port: e.ports[0], grants: msg.grants }
      if (leaderPort != null && leaderPort !== port) {
        leaderPort.postMessage(
          { type: 'forward-attach', grants: item.grants }, [item.port])
      } else if (leaderPort === port) {
        port.postMessage(
          { type: 'forward-attach', grants: item.grants }, [item.port])
      } else {
        pendingAttach.push(item)
      }
    } else if (msg.type === 'daemon-message') {
      if (msg.id != null) replyTargets.set(msg.id, port)
      if (leaderPort != null && leaderPort !== port) {
        leaderPort.postMessage(
          { type: 'forward-daemon-message', id: msg.id, msg: msg.msg },
          transferablesOf(msg.msg))
      } else if (leaderPort == null) {
        pendingDaemon.push({ id: msg.id, msg: msg.msg })
      }
      // leaderPort === port の場合はホストが直接処理する想定のため捨てる
    } else if (msg.type === 'daemon-reply') {
      const target = replyTargets.get(msg.id)
      replyTargets.delete(msg.id)
      if (target != null && target !== port) {
        target.postMessage({ type: 'daemon-reply', id: msg.id, msg: msg.msg })
      }
    }
  })
  port.start()
})
