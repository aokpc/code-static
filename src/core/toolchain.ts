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

/** YoWASP clang（clang.worker / sysroot tar 共有）。 */
export const CLANG_CDN_BASE =
  'https://cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/'
export const CLANG_BUNDLE_URL = `${CLANG_CDN_BASE}gen/bundle.js`
export const SYSROOT_TAR_URL = `${CLANG_CDN_BASE}gen/llvm-resources.tar`
/**
 * avfs clang（移行第4段階）: bundle 経由ではなく素の preview1
 * モジュール llvm.core.wasm（74,467,624 B）を直接 WASI 実行し、
 * sysroot tar（29,634,560 B）は overlay 下層として /usr へ
 * マウントする。どちらもコンパイル初回時に遅延取得し、SHA-256
 * 照合してから使う（SW キャッシュ対象は CLANG_CDN_BASE 配下で
 * legacy と共通。取得単位が変わるため初回ダウンロード量は
 * legacy の bundle 経由と異なる。README の表参照）。
 */
export const CLANG_CORE_WASM_URL = `${CLANG_CDN_BASE}gen/llvm.core.wasm`
export const CLANG_CORE_WASM_SHA256 =
  '543493113384141ee3a5a0007ed1064b9bce7e2db9636d0286c601d7d2c6af60'
export const SYSROOT_TAR_SHA256 =
  '3687836b08a7412da059c8ca041610a62fd74ec7b7e04f789f95a7f7ac2a4915'

/** Pyodide（python.worker）。 */
export const PYODIDE_VERSION = '314.0.8'
export const PYODIDE_CDN_BASE = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`
/** pyodide.mjs の SHA-256（legacy / avfs 両 Python Worker で共用）。 */
export const PYODIDE_MJS_SHA256 =
  '1bb8cc14f9405aaa7cd4e00c12edd0a8539de9cc026618d6ee5a9663f367dc70'

/** basedpyright（LSP Worker と typeshed スタブ供給で同一バージョン）。 */
export const PYRIGHT_VERSION = '1.40.2'
export const PYRIGHT_WORKER_URL = `https://cdn.jsdelivr.net/npm/browser-basedpyright@${PYRIGHT_VERSION}/dist/pyright.worker.js`
export const TYPESHD_BASE_URL = `https://cdn.jsdelivr.net/npm/basedpyright@${PYRIGHT_VERSION}/dist/typeshed-fallback/`
export const TYPESHD_LISTING_URL = `https://data.jsdelivr.com/v1/packages/npm/basedpyright@${PYRIGHT_VERSION}?structure=flat`

/** clangd wasm（public/lsp/clangd.worker.js へは clangd.ts 経由で渡る）。 */
export const CLANGD_BASE_URL =
  'https://unpkg.com/@decompme/clangd-wasm-core-small@23.1.5/dist'

/**
 * ELF実行（blink wasm化 @specy/x86。glibc資産含む）。
 * 旧経路はこのCDN版を使う。新基盤（avfs）用のblink forkは
 * CDN未公開のため public/blink-fork/ に同一オリジンで置き、
 * 初回ELF実行時に遅延importする（URLは avfs-engine.ts の
 * elfModuleUrl()。CDN公開後はそこを差し替える）。
 */
export const ELF_CDN_BASE = 'https://cdn.jsdelivr.net/npm/@specy/x86@7.0.0/'
export const ELF_BUNDLE_URL = `${ELF_CDN_BASE}dist/index.mjs`
export const ELF_DIST_BASE = `${ELF_CDN_BASE}dist/`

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
  {
    name: 'openjdk21-jre.data.gz',
    bytes: 58_528_229,
    sha256:
      '5609c3a0727911630315326bc227b5f2cb141a209bb8f2affe112b5c4fcaa555'
  }
]
export const JAVA_SCRIPT_SHA256 = JAVA_ASSETS[0].sha256

/** .deb展開（data.tar.xz / .zst）。 */
export const XZ_DECOMPRESS_URL =
  'https://cdn.jsdelivr.net/npm/xz-decompress@0.2.3/+esm'
export const FZSTD_URL = 'https://cdn.jsdelivr.net/npm/fzstd@0.1.1/esm/index.mjs'

/** Arduino（avr-gcc wasm + Arduino core資産）。 */
export const ARDUINO_CDN_BASE =
  'https://cdn.jsdelivr.net/npm/@horang-corp/avr-gcc-wasm@0.2.0/'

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

/** diagram.jsonエディターの部品画像（@wokwi/elements。開いた時に遅延取得）。 */
export const WOKWI_ELEMENTS_VERSION = '1.9.2'
export const WOKWI_ELEMENTS_CDN_BASE =
  `https://cdn.jsdelivr.net/npm/@wokwi/elements@${WOKWI_ELEMENTS_VERSION}/`
export const WOKWI_ELEMENTS_BUNDLE_URL =
  `${WOKWI_ELEMENTS_CDN_BASE}dist/wokwi-elements.bundle.min.js`

/** Arduino example 取得元（SWキャッシュ対象外。都度取得する）。 */
export const ARDUINO_EXAMPLES_BASE =
  'https://cdn.jsdelivr.net/gh/arduino/arduino-examples@1.10.2/examples'
export const ARDUINO_CORE_LIBRARIES_BASE =
  'https://cdn.jsdelivr.net/gh/arduino/ArduinoCore-avr@1.8.6/libraries'
export const ARDUINO_SERVO_EXAMPLES_BASE =
  'https://cdn.jsdelivr.net/gh/arduino-libraries/Servo@1.2.2/examples'
export const ARDUINO_LIQUIDCRYSTAL_EXAMPLES_BASE =
  'https://cdn.jsdelivr.net/gh/arduino-libraries/LiquidCrystal@1.0.7/examples'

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
  ELF_CDN_BASE,
  'https://files.pythonhosted.org/',
  'https://cdn.jsdelivr.net/npm/xz-decompress@0.2.3/',
  'https://cdn.jsdelivr.net/npm/fzstd@0.1.1/',
  ARDUINO_CDN_BASE,
  AVR8JS_CDN_BASE,
  PDFJS_CDN_BASE,
  WOKWI_ELEMENTS_CDN_BASE
]
