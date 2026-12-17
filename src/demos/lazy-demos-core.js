// デモプログラム群 zip の遅延ロード判定（純粋関数。単体テスト対象）。
//
// 初期 FS には実体を置かず、`demos` コマンド初回実行時に
// public/demos/ の zip を取得し、SHA-256 照合して workspace/demos
// へ展開する（src/demos/lazy-demos.ts）。展開済み判定は
// demos/.browser-ide-demos.json の version / sha256 一致で行い、
// 一致すれば取得しない（キャッシュ）。--force で再取得する。

/** zip 内エントリ名が展開先配下に収まるか（zip-slip 対策）。 */
export function isSafeDemoEntry(name) {
  if (typeof name !== 'string' || name === '') return false
  if (name.startsWith('/') || name.includes('\\')) return false
  return name
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..')
}

/**
 * 取得が必要か。
 * marker: 展開済みマーカー（{version, sha256} | null）
 * force: --force 指定
 */
export function demosFetchNeeded({ marker, version, sha256, force }) {
  if (force) return true
  if (marker == null) return true
  return marker.version !== version || marker.sha256 !== sha256
}

/** 実行ビットを付ける zip 内パス（事前コンパイル済み ELF）。 */
export const DEMO_EXECUTABLES = [
  'elf/wayland-demo-app',
  'composite/udp_gui/elf-udp-gui',
  'composite/tcp_cli/elf-tcp'
]
