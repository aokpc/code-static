// Python Worker を warm pool へ戻してよいかの判定。
//
// 表示チャネル付き実行では、本家 tkinter の資産配置と X11
// ブリッジ設置が毎 run 行われる（activateDisplay）。しかし
// Tcl interp と X 接続が残るのは実際に tkinter / _tkinter を
// import した場合だけであり、資産を置いただけ・ブリッジを
// 張っただけの Worker は次 run で新しいチャネルへ張り替えて
// 再利用できる。ここを一律再利用不可にすると、GUI 不使用の
// Python 実行でも毎回 Worker が破棄され、warm pool の補充が
// 追いつかない環境（Safari 等）で「Pythonをロード中…」の
// 冷起動が頻発する。
//
// PySide6 は import トリガー読み込みのため、設定 native でも
// 実際に import していなければ side module は dlopen されておらず
// 再利用できる。import した実行だけ再利用不可とする。
//
// C 拡張モジュール（numpy / cv2 等の .so）を import した Worker も
// 再利用不可とする。warm 再利用時の resetInterpreter は baseline
// 外モジュールを sys.modules から外すが、単相初期化の拡張
// モジュールは同一プロセスで再ロードできず、次 run の import が
// `ImportError: cannot load module more than once per process`
// （numpy._core._multiarray_umath 等）で失敗するため。拡張
// モジュールを sys.modules に残す手もあるが、モジュール状態が
// 次の「プロセス」へ漏れ、numpy の再 import 警告も出るため採らない。
// 破棄した分は ProcessManager が warm pool を補充する。
// stdlib の C 拡張は Pyodide 本体へ静的リンクされた builtin で
// ExtensionFileLoader / .so にはならないため、通常の stdlib
// import では再利用可のままになる。

/**
 * sys.modules の [名前, origin, loader クラス名] 一覧から、
 * baseline 外の C 拡張モジュール名を抽出する。
 * @param {Iterable<[string, string, string]>} entries
 * @param {Iterable<string>} baselineNames Pyodide ロード直後の
 *   sys.modules キー
 * @returns {string[]}
 */
export function extensionModuleNames(entries = [], baselineNames = []) {
  const baseline = new Set(baselineNames)
  const names = []
  for (const entry of entries) {
    const [name, origin, loader] = entry ?? []
    if (name == null || baseline.has(name)) continue
    if (loader === 'ExtensionFileLoader' ||
        /\.(so|pyd)$/.test(origin ?? '')) {
      names.push(name)
    }
  }
  return names
}

/**
 * dlopen 済み動的ライブラリ一覧から baseline 外のものを抽出する。
 * sys.modules に残らない形でロードされた .so（cv2.so は
 * sys.modules['cv2'] がパッケージへ差し替わる、import 失敗時の
 * 後片付け、ctypes.CDLL 等）もこちらで拾う。
 * @param {Iterable<string>} currentNames
 * @param {Iterable<string>} baselineNames
 * @returns {string[]}
 */
export function addedDynamicLibraries(currentNames = [], baselineNames = []) {
  const baseline = new Set(baselineNames)
  return [...currentNames].filter((name) => !baseline.has(name))
}

/**
 * @param {object} state
 * @param {boolean} state.tkinterNative 本家 tkinter 資産を配置済みか
 * @param {Iterable<string>} state.moduleNames 終了時の sys.modules キー
 * @param {boolean} state.pyside6Imported PySide6 を実際に import したか
 * @param {Iterable<string>} state.extensionModules baseline 外の
 *   C 拡張モジュール名（extensionModuleNames の結果）
 * @param {Iterable<string>} state.dynamicLibraries baseline 外の
 *   dlopen 済みライブラリ（addedDynamicLibraries の結果）
 * @returns {boolean} warm pool へ戻してよいか
 */
export function pythonWorkerReusable({
  tkinterNative = false,
  moduleNames = [],
  pyside6Imported = false,
  extensionModules = [],
  dynamicLibraries = []
} = {}) {
  if (pyside6Imported) return false
  for (const _name of extensionModules) return false
  for (const _name of dynamicLibraries) return false
  if (!tkinterNative) return true
  for (const name of moduleNames) {
    if (name === 'tkinter' || name.startsWith('tkinter.') ||
        name === '_tkinter') {
      return false
    }
  }
  return true
}
