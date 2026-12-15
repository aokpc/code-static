// 独自Node.jsランタイム（node.worker）とホスト（メインスレッド）の
// 双方向プロトコル（第2段階）。
//
// 実行リクエスト（ToolRequest）の最中に、Worker側のhttp疑似サーバや
// child_processがホストへ処理を委譲するためのメッセージ群。
// - exec: シェル外部コマンド委譲（spawn / exec / execFile / fork）。
//   開始応答（pid）の後にstdout/stderr/exitイベントが流れる。
//   同期版（spawnSync等）はsyncSabへ結果を書いてAtomics.notifyする。
// - http-listen / http-close: プレビューSWへ疑似サーバを登録・解除する。
//   リクエストはnode-http-requestでWorkerへ届き、
//   node-http-responseで応答する（応答はバッファリングされる）。
// - ipc: forkした子（別Worker）とのprocess.send往復をホストが中継する。

export interface NodeExecRequest {
  kind: 'exec'
  seq: number
  /** 実行ファイル名（shellCommandがある場合は使わない） */
  command: string
  args: string[]
  /** shell:true / exec() のコマンド文字列（シェルで解釈する） */
  shellCommand?: string
  cwd: string
  env: Record<string, string>
  /** 開始時に流すstdin（execのinput等）。以降はnode-host-stdinで送る */
  input?: Uint8Array
  /** fork: nodeモジュール実行＋IPCチャネル付き */
  fork?: boolean
  /** 同期実行用SAB。結果はここへ書かれ、WorkerはAtomics.waitで待つ */
  syncSab?: SharedArrayBuffer
  /** 同期実行のstdout/stderr各上限（SAB容量の算定にも使う） */
  maxBuffer?: number
  /** stderrをstdoutへ合流する（Python subprocessのstderr=STDOUT） */
  mergeStderr?: boolean
}

export type NodeHostRequest =
  | NodeExecRequest
  | { kind: 'http-listen'; seq: number; serverId: string; port: number; host?: string }
  | { kind: 'http-close'; seq: number; serverId: string }

/** Worker -> ホスト */
export type NodeHostMessage =
  | { type: 'node-host-request'; id: number; request: NodeHostRequest }
  | {
      type: 'node-host-stdin'
      id: number
      seq: number
      data?: Uint8Array
      eof?: boolean
    }
  | { type: 'node-host-kill'; id: number; seq: number; signal?: string }
  | { type: 'node-host-ipc'; id: number; seq: number; message: unknown }
  | {
      type: 'node-http-response'
      id: number
      reqId: number
      status: number
      statusMessage?: string
      headers: [string, string][]
      body: Uint8Array
    }

/** ホスト -> Worker */
export type NodeHostReply =
  | {
      type: 'node-host-response'
      id: number
      seq: number
      ok: boolean
      result?: unknown
      error?: string
      code?: string
    }
  | {
      type: 'node-host-event'
      id: number
      seq: number
      event: 'stdout' | 'stderr' | 'exit' | 'error' | 'ipc' | 'disconnect'
      data?: Uint8Array
      code?: number | null
      signal?: string | null
      message?: unknown
    }
  | {
      type: 'node-http-request'
      id: number
      serverId: string
      reqId: number
      method: string
      /** パス＋クエリ（例: /api/items?x=1） */
      url: string
      headers: Record<string, string>
      body: Uint8Array
    }

/** http-listen成功時の結果。 */
export interface NodeHttpListenResult {
  port: number
  /** プレビューURL（同一オリジンSW経由）。SW未制御時はundefined */
  url?: string
}

/**
 * 同期実行SABのレイアウト:
 * header Int32 = [done, metaLen, stdoutLen, stderrLen, started]
 * （先頭64バイト内。startedはコマンド存在確認後に立つ。Python
 * subprocessがPopenコンストラクタで不在を検出するために使う）
 * 以降に meta JSON / stdout / stderr の順でバイト列を置く。
 */
export const SYNC_HEADER_BYTES = 64

export interface NodeExecSyncMeta {
  code: number | null
  signal: string | null
  error?: string
  errorCode?: string
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
}
