// メインスレッド（tools.ts）と各Worker（clang / wasm / python）の共通プロトコル。

/**
 * pipのインストール先（ZenFS上、永続化される）。
 * Python実行時はPyodide FSの同じパスへ同期してsys.pathに載せ、
 * basedpyrightにも同じパスを見せる。
 */
export const SITE_PACKAGES_DIR =
  '/home/user/.local/lib/python3.14/site-packages'

/**
 * dpkg / aptで導入した.debの展開先（ZenFS上、永続化される）。
 * ELF実行時はゲストFSの / へマウントされ、usr/bin等がPATHから
 * 実行できるようになる。
 */
export const ROOTFS_DIR = '/home/user/.local/rootfs'

/**
 * 収集範囲配下のファイル群。キーは収集ルート（ToolRequest.filesRoot、
 * 無ければcwd）からの相対パス。
 */
export type FileTree = Record<string, Uint8Array>

export interface ToolRequest {
  type: 'run'
  id: number
  /** 表示言語（Worker側メッセージ用。メインスレッドが現在言語を渡す） */
  locale?: 'ja' | 'en'
  /** clang / clang++ / wasm / python の引数（コマンド名は含まない。wasmはargv全体） */
  args: string[]
  /** cwd（ZenFS上の絶対パス） */
  cwd: string
  env: Record<string, string>
  /** 収集範囲配下のファイル（clang: ソース、wasm: preopen、python: 同期投入） */
  files: FileTree
  /**
   * filesのツリーが根付く絶対パス（設定 browser-ide.fs.collectRoot）。
   * 無ければcwd。cwd自体は従来どおり作業ディレクトリで、収集範囲だけが
   * 広がる。書き込み時同期・書き戻しの相対パスもこのルート基準。
   */
  filesRoot?: string
  /** wasm実行時のバイナリ */
  wasm?: Uint8Array
  /** 対話stdinチャネル（SAB）。bytes入力の場合はメイン側が書き込んでEOFにする */
  stdinSab?: SharedArrayBuffer
  /**
   * SABが使えない環境向けの確定済みstdin（パイプ/リダイレクト入力）。
   * stdinSabがある場合はそちらを使う。
   */
  stdinBytes?: Uint8Array
  /** stdinがターミナル対話かどうか（isatty判定用） */
  stdinIsTty: boolean
  /**
   * SAB遅延FSチャネル。コピー範囲外（collectRoot外・除外ディレクトリ）
   * へのアクセスをホストへ同期依頼してZenFSから読む。SAB不可環境では
   * 渡されず、従来どおり範囲外は見えない。
   */
  lazyFsSab?: SharedArrayBuffer
  /** Python割り込みバッファ（Ctrl+CでSIGINT=2を書く） */
  interruptSab?: SharedArrayBuffer
  /**
   * site-packages配下のファイル群（キーは相対パス）。
   * Worker再生成後やpip更新後の初回だけ送り、Worker側で置き換える。
   * undefinedならWorker内の現状を維持する。
   */
  sitePackages?: FileTree
  /**
   * rootfs配下のファイル群（キーはゲスト絶対パスから先頭の/を除いたもの。
   * 例: usr/bin/nano）。ELF実行時のみ送る。undefinedならrootfs無し。
   */
  rootfs?: FileTree
  /** rootfs内のシンボリックリンク（キー同上、値はリンク先） */
  rootfsLinks?: Record<string, string>
  /**
   * Jupyterノートブックのセル実行（python Worker）。
   * codeを永続グローバルで実行し、結果・display・エラーは
   * done応答のnotebookフィールドで返す。restartで変数と
   * ノートブック内でimportしたモジュールをリセットする。
   * inputSabはinput()用の同期チャネル（SAB不可環境では渡さず、
   * input()はEOFErrorになる）。
   */
  notebook?: {
    code: string
    restart?: boolean
    inputSab?: SharedArrayBuffer
  }
  /** 独自Node: child_process.forkの子としてIPC（process.send）を有効化する */
  nodeIpc?: boolean
  /** 独自Node: worker_threadsの入れ子Workerとして実行する（親Workerが送る） */
  nodeWorker?: {
    threadId: number
    workerData: unknown
    parentPort: MessagePort
    name?: string
    environmentData: Array<[string, unknown]>
  }
}

/**
 * 実行中のファイル変更（書き込み時同期）。
 * Worker側FSの書き込み・削除・リネームを検出した時点でホストへ送り、
 * ホストがZenFSへ適用する。終了時の差分書き戻しは保険として残る。
 * path/from/toは収集ルート（filesRoot、無ければcwd）からの相対パス。
 * nodejs等の実行系も同じ形で乗れる。
 */
export type FileSyncChange =
  | { kind: 'write'; path: string; data: Uint8Array }
  | { kind: 'delete'; path: string }
  | { kind: 'rename'; from: string; to: string; data?: Uint8Array }

/** ノートブック出力のMIMEバンドル（値はテキスト、image/png等はbase64）。 */
export type NotebookMimeBundle = Record<string, string>

export interface NotebookCellResult {
  /** 最後の式の結果（execute_result相当）。無ければundefined */
  result?: NotebookMimeBundle
  /** display()・matplotlib図などの表示出力（順序保持） */
  displays: NotebookMimeBundle[]
  /** 例外（ename / evalue / traceback行） */
  error?: { name: string; message: string; traceback: string[] }
}

export type ToolResponse =
  | { type: 'stdout'; id: number; data: Uint8Array }
  | { type: 'stderr'; id: number; data: Uint8Array }
  | { type: 'progress'; id: number; message: string }
  | { type: 'fsync'; id: number; changes: FileSyncChange[] }
  /** ノートブックのinput()要求。ホストは入力をnotebook.inputSabへ書く */
  | { type: 'notebook-input'; id: number; prompt: string }
  | {
      type: 'done'
      id: number
      code: number
      files?: FileTree
      /** pip install/uninstall後のsite-packages全体（永続化用） */
      sitePackages?: FileTree
      /** ノートブックセル実行の結果 */
      notebook?: NotebookCellResult
    }
  | { type: 'error'; id: number; message: string }
