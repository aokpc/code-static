// CDNツールチェーンのバージョン固定URLの単一定義。
//
// 以前は同じバージョン文字列が src 各所と Service Worker
// （public/coi-serviceworker.js の TOOLCHAIN_PREFIXES）に二重管理され、
// 片方だけ更新すると「取得は新版・SWキャッシュ対象は旧版」になって
// オフラインで使えない／古い資産を掴む事故が起きた。
// ここを唯一の定義とし、SWへは vite.config.ts のプラグインが
// TOOLCHAIN_CACHE_PREFIXES をビルド時に注入する。
// バージョンを上げるときはこのファイルだけを変更する
// （SHA-256照合値を持つ資産は integrity 照合側のハッシュも更新が必要）。
import type { OfflineTarget } from './offline-cache-core.js'

/** YoWASP clang（llvm.core.wasm / sysroot tar）。 */
export const CLANG_CDN_BASE =
  'https://cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/'
export const SYSROOT_TAR_URL = `${CLANG_CDN_BASE}gen/llvm-resources.tar`
/**
 * clang: 素の preview1 モジュール llvm.core.wasm
 * （74,467,624 B）を直接 WASI 実行し、sysroot tar
 * （29,634,560 B）は overlay 下層として /usr へマウントする。
 * どちらもコンパイル初回時に遅延取得し、SHA-256 照合してから使う。
 */
export const CLANG_CORE_WASM_URL = `${CLANG_CDN_BASE}gen/llvm.core.wasm`
export const CLANG_CORE_WASM_SHA256 =
  '543493113384141ee3a5a0007ed1064b9bce7e2db9636d0286c601d7d2c6af60'
export const SYSROOT_TAR_SHA256 =
  '3687836b08a7412da059c8ca041610a62fd74ec7b7e04f789f95a7f7ac2a4915'

/** Pyodide（Python Worker）。 */
export const PYODIDE_VERSION = '314.0.8'
export const PYODIDE_CDN_BASE = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`
/** pyodide.mjs の SHA-256。 */
export const PYODIDE_MJS_SHA256 =
  '1bb8cc14f9405aaa7cd4e00c12edd0a8539de9cc026618d6ee5a9663f367dc70'
/**
 * loadPyodide が indexURL から取得する固定名ファイル。
 * pyodide.js（classic script版）は使わないため含めない。
 */
export const PYODIDE_CORE_FILES: readonly string[] = [
  'pyodide.mjs',
  'pyodide.asm.mjs',
  'pyodide.asm.wasm',
  'python_stdlib.zip',
  'pyodide-lock.json'
]
export const PYODIDE_LOCK_URL = `${PYODIDE_CDN_BASE}pyodide-lock.json`
/**
 * オフライン一括取得で lock から解決して含めるパッケージ。
 * pygame-ce は import 検知で先行取得、micropip は pip で使う。
 * それ以外のパッケージは import 時に都度取得する（容量が大きいため
 * 一括対象にしない）。
 */
export const PYODIDE_OFFLINE_PACKAGES: readonly string[] = [
  'pygame-ce',
  'micropip'
]

/** basedpyright（LSP Worker と typeshed スタブ供給で同一バージョン）。 */
export const PYRIGHT_VERSION = '1.40.2'
export const PYRIGHT_WORKER_URL = `https://cdn.jsdelivr.net/npm/browser-basedpyright@${PYRIGHT_VERSION}/dist/pyright.worker.js`
export const TYPESHD_BASE_URL = `https://cdn.jsdelivr.net/npm/basedpyright@${PYRIGHT_VERSION}/dist/typeshed-fallback/`
export const TYPESHD_LISTING_URL = `https://data.jsdelivr.com/v1/packages/npm/basedpyright@${PYRIGHT_VERSION}?structure=flat`
/**
 * typeshedスタブ全体（5,410ファイル・展開後13.5MB）を束ねた
 * 同一オリジンzip（public/typeshed/<版>/、生成は
 * scripts/build-typeshed-zip.py）。定義ジャンプ用スタブ供給
 * （builtin-files.ts）はこれを1ファイルで取得し、オフライン
 * 一括ダウンロードでもPyrightカテゴリとして温める。取得・照合に
 * 失敗した場合はCDNのファイル単位取得へフォールバックする。
 * バージョンを上げるときはzip再生成とこのpin更新をセットで行う。
 */
export const TYPESHD_ZIP_PATH = `typeshed/${PYRIGHT_VERSION}/typeshed-fallback.zip`
export const TYPESHD_ZIP_BYTES = 4_137_831
export const TYPESHD_ZIP_SHA256 =
  '20b06ee109bce2597c230ea98a35578f31f3aa9f03e54c75d87b24fdd2622195'

/** clangd wasm（public/lsp/clangd.worker.js へは clangd.ts 経由で渡る）。 */
export const CLANGD_BASE_URL =
  'https://unpkg.com/@decompme/clangd-wasm-core-small@23.1.5/dist'
export const CLANGD_JS_URL = `${CLANGD_BASE_URL}/clangd.js`
export const CLANGD_WASM_URL = `${CLANGD_BASE_URL}/clangd.wasm`

/**
 * Java（移行第6段階）: emscripten-forge openjdk21 21.0.10 build1 の
 * prelinked runtime（約66.5MB）。個別ファイルのCDN配信が無く
 * （conda パッケージ tar.bz2 のみ、125MB＋再リンク用静的ライブラリ
 * 込み）、blink fork と同じ例外として同一オリジン
 * public/openjdk21/ へ置き、Java 初回実行時に遅延取得＋
 * SHA-256 照合する（SW の stale-while-revalidate で2回目以降は
 * キャッシュ）。出所・ライセンスは public/openjdk21/README.md。
 * JRE 展開回避（overlay）は全体が遅くなるため既定にしない。
 */
export const JAVA_ASSET_DIR = 'openjdk21/'
export const JAVA_ASSETS: ReadonlyArray<{
  name: string
  bytes: number
  sha256: string
}> = [
  {
    name: 'openjdk21.js',
    bytes: 428_166,
    sha256:
      '090a5e0803a894ca2b4b931d26210338ed5f29c5d436d18cd34fefd1727937e7'
  },
  {
    name: 'openjdk21.wasm',
    bytes: 7_519_238,
    sha256:
      '4f04798fab702a6429d930ca5db5e748d92c59ced30085068cb2233774c5c6e9'
  },
  {
    name: 'openjdk21-jre.json',
    bytes: 6_211,
    sha256:
      '65ccb3aed8ca03bc6168d4ac12fb4d29cc847c6d84c0111e7cb803d16a1c95da'
  },
  // jre.data.gz（58,528,229B、SHA-256
  // 5609c3a0727911630315326bc227b5f2cb141a209bb8f2affe112b5c4fcaa555）は
  // Cloudflare Pages の 25MiB/ファイル制限を超えるため 20MB×3 に分割
  // 配置し、取得時に結合する（src/avfs/runtimes/java.js）
  {
    name: 'openjdk21-jre.data.gz.part00',
    bytes: 20_000_000,
    sha256:
      'ca7c37c73d34fe0b24d1dfc6ca67d9d666eaf8bf480501015f68f0ffafc5ad98'
  },
  {
    name: 'openjdk21-jre.data.gz.part01',
    bytes: 20_000_000,
    sha256:
      '13669edbb1751839a018019f742a8dff03dcb0a3aaeb865a579021fcaaaf34b8'
  },
  {
    name: 'openjdk21-jre.data.gz.part02',
    bytes: 18_528_229,
    sha256:
      '53508dad4a11ecf95fee645aa15c83ad6b087351c9008ff6d55c774d5f0e9f41'
  }
]
export const JAVA_SCRIPT_SHA256 = JAVA_ASSETS[0].sha256

/**
 * 本家 tkinter（Tcl/Tk 9.0.5 + Xft/fontconfig + Noto Sans CJK JP
 * サブセット）資産。public/tkinter/ 同一オリジン配置で、表示実行時のみ遅延取得し
 * SHA-256 照合する。各ファイルとも Cloudflare Pages の
 * 25MiB/ファイル制限内（.so 約4.5MB / zip 約5.0MB）。
 */
export const TKINTER_ASSET_DIR = 'tkinter/'
export const TKINTER_ASSETS: ReadonlyArray<{
  name: string
  bytes: number
  sha256: string
}> = [
  {
    name: '_tkinter.cpython-314-wasm32-emscripten.so',
    bytes: 4_537_442,
    sha256:
      '20c96418476b4d7b0ff4ce41d7383e5749f5d803a82f4cf212ba3f4fde1ad651'
  },
  {
    name: 'tk-assets.zip',
    bytes: 5_053_077,
    sha256:
      'ed9fd795f2d5328350485dbd00bb4f56cca06be179afd558ce785541b26d0a44'
  }
]

/**
 * 本家 PySide6（Qt 6.12.1 QtCore/QtGui/QtWidgets）分離配布
 * パッケージ（GPL-3.0-only）。public/pyside6/<版>/ へ分離配置し、
 * 設定 code-static.runtime.python.pyside6=native の実行時のみ
 * manifest（SHA-256 pin 照合）と wheel（13,392,266 B、日本語フォント同梱、Pages の
 * 25MiB/ファイル制限内）を遅延取得する。対応ソース tarball
 * （73,811,272 B）は制限超のため同所 corresponding-source/ へ
 * 20MB×4 分割配置（結合手順・結合後 SHA-256 は同 README）。
 * ローダーも同所配置で native 実行時に Worker が動的 import する。
 */
export const PYSIDE6_VERSION = '6.12.1+pyodide314.0.8.r2'
export const PYSIDE6_ASSET_DIR = `pyside6/${PYSIDE6_VERSION}/`
export const PYSIDE6_MANIFEST_SHA256 =
  '50494904ebc9b227aa95bb207d6c33105a3e3d6ce5d88f9dc44140f90530fe29'

/**
 * 初回起動FSへの遅延追加ファイル（CLIツールdeb、デモzip）の
 * 資産パス・サイズ・SHA-256 pinは src/core/initial-files-core.js。
 * 起動後に通知を出して取得し、~/workspace/<file> へ追加する
 * （展開はしない）。
 */

/** .deb展開（data.tar.xz / .zst）。 */
export const XZ_DECOMPRESS_URL =
  'https://cdn.jsdelivr.net/npm/xz-decompress@0.2.3/+esm'
export const FZSTD_URL = 'https://cdn.jsdelivr.net/npm/fzstd@0.1.1/esm/index.mjs'

/** Arduino（avr-gcc wasm + Arduino core資産）。 */
export const ARDUINO_CDN_BASE =
  'https://cdn.jsdelivr.net/npm/@horang-corp/avr-gcc-wasm@0.2.0/'
/**
 * コンパイルWorkerが駆動するツール（tools/<name>.mjs + .wasm）。
 * SHA-256照合値は src/workers/arduino.worker.ts の TOOL_SHA256。
 */
export const ARDUINO_TOOLS = [
  'cc1plus',
  'avr-as',
  'avr-ld',
  'avr-objcopy'
] as const

/** Arduinoエミュレーター（avr8js、MIT。実行時に遅延取得）。 */
export const AVR8JS_VERSION = '0.21.1'
export const AVR8JS_CDN_BASE =
  `https://cdn.jsdelivr.net/npm/avr8js@${AVR8JS_VERSION}/`
export const AVR8JS_BUNDLE_URL = `${AVR8JS_CDN_BASE}+esm`

/** PDF表示（pdf.js。内蔵PDFビューアが遅延取得する）。 */
export const PDFJS_VERSION = '6.5.438'
export const PDFJS_CDN_BASE = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/`
export const PDFJS_MODULE_URL = `${PDFJS_CDN_BASE}build/pdf.min.mjs`
export const PDFJS_WORKER_URL = `${PDFJS_CDN_BASE}build/pdf.worker.min.mjs`
/** cmaps / standard_fonts / wasm の列挙用（jsDelivr data API）。 */
export const PDFJS_LISTING_URL = `https://data.jsdelivr.com/v1/packages/npm/pdfjs-dist@${PDFJS_VERSION}?structure=flat`

/** diagram.jsonエディターの部品画像（@wokwi/elements。開いた時に遅延取得）。 */
export const WOKWI_ELEMENTS_VERSION = '1.9.2'
export const WOKWI_ELEMENTS_CDN_BASE =
  `https://cdn.jsdelivr.net/npm/@wokwi/elements@${WOKWI_ELEMENTS_VERSION}/`
export const WOKWI_ELEMENTS_BUNDLE_URL =
  `${WOKWI_ELEMENTS_CDN_BASE}dist/wokwi-elements.bundle.min.js`

/**
 * Arduino example 取得元。タグ固定URLのためSWツールチェーン
 * キャッシュ対象に含める（オフライン一括取得でも温める）。
 */
export const ARDUINO_EXAMPLES_BASE =
  'https://cdn.jsdelivr.net/gh/arduino/arduino-examples@1.10.2/examples'
export const ARDUINO_CORE_LIBRARIES_BASE =
  'https://cdn.jsdelivr.net/gh/arduino/ArduinoCore-avr@1.8.6/libraries'
export const ARDUINO_SERVO_EXAMPLES_BASE =
  'https://cdn.jsdelivr.net/gh/arduino-libraries/Servo@1.2.2/examples'
export const ARDUINO_LIQUIDCRYSTAL_EXAMPLES_BASE =
  'https://cdn.jsdelivr.net/gh/arduino-libraries/LiquidCrystal@1.0.7/examples'

/**
 * オフライン一括ダウンロードの固定対象（CDN側）。
 * 動的列挙分（pdf.js副資産・Arduino資産・Pyodideパッケージ・
 * Arduino example）と同一オリジン分（offline-manifest.json、
 * typeshed zip含む）は
 * src/core/offline-cache.ts が組み立てる。カテゴリIDの表示名も同所。
 * bytes が分かるものだけ容量見込みに含める。
 */
export const OFFLINE_FIXED_TARGETS: readonly OfflineTarget[] = [
  {
    url: CLANG_CORE_WASM_URL,
    category: 'clang',
    label: 'llvm.core.wasm',
    bytes: 74_467_624,
    sha256: CLANG_CORE_WASM_SHA256
  },
  {
    url: SYSROOT_TAR_URL,
    category: 'clang',
    label: 'llvm-resources.tar',
    bytes: 29_634_560,
    sha256: SYSROOT_TAR_SHA256
  },
  { url: CLANGD_JS_URL, category: 'clangd', label: 'clangd.js' },
  // clangd.wasm は約61.6MB（正確なbytesは未固定のため容量見込み外）
  { url: CLANGD_WASM_URL, category: 'clangd', label: 'clangd.wasm' },
  ...PYODIDE_CORE_FILES.map((name) => ({
    url: `${PYODIDE_CDN_BASE}${name}`,
    category: 'python',
    label: name,
    ...(name === 'pyodide.mjs' ? { sha256: PYODIDE_MJS_SHA256 } : {})
  })),
  { url: PYRIGHT_WORKER_URL, category: 'pyright', label: 'pyright.worker.js' },
  // typeshedは同一オリジンzip（offline-manifest経由、offline-cache.tsで
  // pyrightカテゴリへ寄せる）で一括取得する
  { url: PDFJS_MODULE_URL, category: 'pdf', label: 'pdf.min.mjs' },
  { url: PDFJS_WORKER_URL, category: 'pdf', label: 'pdf.worker.min.mjs' },
  { url: PDFJS_LISTING_URL, category: 'pdf', label: 'pdf.js index' },
  ...ARDUINO_TOOLS.flatMap((tool) => [
    {
      url: `${ARDUINO_CDN_BASE}tools/${tool}.mjs`,
      category: 'arduino',
      label: `${tool}.mjs`
    },
    {
      url: `${ARDUINO_CDN_BASE}tools/${tool}.wasm`,
      category: 'arduino',
      label: `${tool}.wasm`
    }
  ]),
  { url: XZ_DECOMPRESS_URL, category: 'misc', label: 'xz-decompress' },
  { url: FZSTD_URL, category: 'misc', label: 'fzstd' },
  { url: AVR8JS_BUNDLE_URL, category: 'misc', label: 'avr8js' },
  {
    url: WOKWI_ELEMENTS_BUNDLE_URL,
    category: 'misc',
    label: 'wokwi-elements'
  }
]

/**
 * SWツールチェーンキャッシュ（cache-first・アプリ更新で消さない）の対象。
 * バージョン固定URLのみ。activate時に範囲外エントリが掃除されるため、
 * バージョンを上げると旧版キャッシュは自動で消える。
 * pip wheel（files.pythonhosted.org）はバージョン固定ではないが、
 * 再取得コスト回避のため対象に含める（PyPIのJSON APIは含めない）。
 */
export const TOOLCHAIN_CACHE_PREFIXES: readonly string[] = [
  CLANG_CDN_BASE,
  PYODIDE_CDN_BASE,
  `https://cdn.jsdelivr.net/npm/browser-basedpyright@${PYRIGHT_VERSION}/`,
  // typeshedスタブのエディタ供給（builtin-files.ts）用
  `https://cdn.jsdelivr.net/npm/basedpyright@${PYRIGHT_VERSION}/`,
  `https://data.jsdelivr.com/v1/packages/npm/basedpyright@${PYRIGHT_VERSION}`,
  'https://unpkg.com/@decompme/clangd-wasm-core-small@23.1.5/',
  'https://files.pythonhosted.org/',
  'https://cdn.jsdelivr.net/npm/xz-decompress@0.2.3/',
  'https://cdn.jsdelivr.net/npm/fzstd@0.1.1/',
  ARDUINO_CDN_BASE,
  AVR8JS_CDN_BASE,
  PDFJS_CDN_BASE,
  `https://data.jsdelivr.com/v1/packages/npm/pdfjs-dist@${PDFJS_VERSION}`,
  WOKWI_ELEMENTS_CDN_BASE,
  // Arduino example（タグ固定。末尾スラッシュまで含めて前方一致させる）
  `${ARDUINO_EXAMPLES_BASE}/`,
  `${ARDUINO_CORE_LIBRARIES_BASE}/`,
  `${ARDUINO_SERVO_EXAMPLES_BASE}/`,
  `${ARDUINO_LIQUIDCRYSTAL_EXAMPLES_BASE}/`
]
