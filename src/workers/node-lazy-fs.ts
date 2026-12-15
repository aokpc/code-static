// 独自Node: SAB遅延FSのmemfs接続。
//
// コピー範囲（collectRoot配下、node_modules込み）外のパスと、
// 除外ディレクトリ（.git / __pycache__、ホーム収集時の.local）配下は
// スナップショットに含まれない。アクセス時にホストへSAB同期依頼して
// memfsへ取り込み、以後はmemfs側キャッシュで応答する（再往復なし）。
// 範囲外への書き込みはclose/writeFileの節目でホストへ直接書き戻す。
// 競合は最終書き込み優先（既存の書き込み時同期と同じ）。
import path from 'path-browserify'
import type { LazyFsClient } from '../shell/lazy-fs-channel'

const EXCLUDED_SEGMENTS = new Set(['.git', '__pycache__'])

interface VolLike {
  existsSync(path: string): boolean
  mkdirSync(path: string, options?: { recursive?: boolean }): unknown
  writeFileSync(path: string, data: Uint8Array): unknown
  readFileSync(path: string): unknown
  statSync(path: string): { isDirectory(): boolean; isFile(): boolean }
  unlinkSync(path: string): unknown
}

export class NodeLazyFs {
  /** 取り込み済みファイル（collectFsの回収対象から外す） */
  readonly fetched = new Set<string>()
  /** readdirで名前だけ判明した未取得ファイル */
  private placeholders = new Set<string>()
  /** ホストにも無いことが判明したパス */
  private negative = new Set<string>()
  /** 一覧取得済みディレクトリ */
  private listed = new Set<string>()

  constructor(
    private client: LazyFsClient,
    private vol: VolLike,
    private root: string
  ) {}

  /** スナップショットに含まれ得ないパスか（遅延取得の対象か）。 */
  isLazyPath(abs: string): boolean {
    const normalized = path.normalize(abs)
    if (
      normalized !== '/home/user' &&
      !normalized.startsWith('/home/user/') &&
      normalized !== '/mnt' &&
      !normalized.startsWith('/mnt/') &&
      normalized !== '/workspace' &&
      !normalized.startsWith('/workspace/')
    ) {
      return false
    }
    const rel =
      normalized === this.root
        ? ''
        : normalized.startsWith(`${this.root}/`)
          ? normalized.slice(this.root.length + 1)
          : null
    if (rel == null) return true
    if (rel === '') return false
    if (
      this.root === '/home/user' &&
      (rel === '.local' || rel.startsWith('.local/'))
    ) {
      return true
    }
    return rel.split('/').some((part) => EXCLUDED_SEGMENTS.has(part))
  }

  private hostPath(abs: string): string {
    const normalized = path.normalize(abs)
    if (normalized === '/workspace') return '/home/user/workspace'
    if (normalized.startsWith('/workspace/')) {
      return `/home/user/workspace${normalized.slice('/workspace'.length)}`
    }
    return normalized
  }

  private volPath(abs: string): string {
    return path.normalize(abs)
  }

  /**
   * パスをmemfsへ取り込む。ファイルなら内容まで、ディレクトリなら
   * ディレクトリ自体まで。存在すればtrue。
   */
  ensure(abs: string): boolean {
    const target = this.volPath(abs)
    if (!this.isLazyPath(target)) return this.vol.existsSync(target)
    if (this.fetched.has(target)) return true
    if (this.negative.has(target)) return false
    if (this.vol.existsSync(target) && !this.placeholders.has(target)) {
      // 既にmemfsにある（ゲストが作った等）。ディレクトリは一覧が
      // 未取得でも存在自体は真
      try {
        if (this.vol.statSync(target).isDirectory()) return true
      } catch {
        /* fallthrough */
      }
      return true
    }
    // statを挟まず直接読む（往復半減）。ディレクトリならreadが失敗する
    const data = this.client.readFile(this.hostPath(target))
    if (data == null) {
      const stat = this.client.stat(this.hostPath(target))
      if (stat?.kind === 'directory') {
        this.vol.mkdirSync(target, { recursive: true })
        return true
      }
      this.negative.add(target)
      return false
    }
    this.vol.mkdirSync(path.dirname(target), { recursive: true })
    this.vol.writeFileSync(target, data)
    this.placeholders.delete(target)
    this.fetched.add(target)
    return true
  }

  /** ディレクトリ一覧を取り込む（ファイルは名前だけのプレースホルダ）。 */
  ensureListing(abs: string): boolean {
    const target = this.volPath(abs)
    if (!this.isLazyPath(target)) return this.vol.existsSync(target)
    if (this.listed.has(target)) return true
    const entries = this.client.readdir(this.hostPath(target))
    if (entries == null) {
      // ファイルかもしれない。ensureで判定する
      return this.ensure(target)
    }
    this.vol.mkdirSync(target, { recursive: true })
    for (const entry of entries) {
      const child = `${target}/${entry.name}`
      if (this.vol.existsSync(child)) continue
      if (entry.kind === 'directory') {
        this.vol.mkdirSync(child, { recursive: true })
      } else {
        this.vol.writeFileSync(child, new Uint8Array(0))
        this.placeholders.add(child)
      }
    }
    this.listed.add(target)
    // 小ファイルは一括プリフェッチする（1件ずつの往復は遅いため）。
    // 大きいファイルはアクセス時の単体取得に任せる
    const filePaths = entries
      .filter((entry) => entry.kind === 'file')
      .map((entry) => `${target}/${entry.name}`)
      .filter((child) => this.placeholders.has(child))
    if (filePaths.length > 0) {
      const fetched = this.client.readMany(
        filePaths.map((child) => this.hostPath(child))
      )
      for (const child of filePaths) {
        const data = fetched.get(this.hostPath(child))
        if (data == null) continue
        this.vol.writeFileSync(child, data)
        this.placeholders.delete(child)
        this.fetched.add(child)
      }
    }
    return true
  }

  /** 書き込み前に親ディレクトリをmemfsへ用意する。 */
  ensureParent(abs: string): void {
    const target = this.volPath(abs)
    if (!this.isLazyPath(target)) return
    this.vol.mkdirSync(path.dirname(target), { recursive: true })
    this.negative.delete(target)
  }

  /** 範囲外ファイルの内容をホストへ書き戻す。 */
  writeBack(abs: string): void {
    const target = this.volPath(abs)
    if (!this.isLazyPath(target)) return
    let data: Uint8Array
    try {
      data = new Uint8Array(this.vol.readFileSync(target) as Uint8Array)
    } catch {
      return
    }
    if (this.client.writeFile(this.hostPath(target), data)) {
      this.fetched.add(target)
      this.placeholders.delete(target)
      this.negative.delete(target)
    }
  }

  mkdir(abs: string): void {
    const target = this.volPath(abs)
    if (!this.isLazyPath(target)) return
    this.client.mkdir(this.hostPath(target))
    this.negative.delete(target)
  }

  unlink(abs: string): void {
    const target = this.volPath(abs)
    if (!this.isLazyPath(target)) return
    this.client.unlink(this.hostPath(target))
    this.fetched.delete(target)
    this.placeholders.delete(target)
    this.negative.add(target)
  }

  rename(from: string, to: string): void {
    const src = this.volPath(from)
    const dst = this.volPath(to)
    const srcLazy = this.isLazyPath(src)
    const dstLazy = this.isLazyPath(dst)
    if (srcLazy && dstLazy) {
      this.client.rename(this.hostPath(src), this.hostPath(dst))
      if (this.fetched.delete(src)) this.fetched.add(dst)
      this.negative.add(src)
      this.negative.delete(dst)
    } else if (dstLazy) {
      this.writeBack(dst)
    } else if (srcLazy) {
      this.client.unlink(this.hostPath(src))
      this.fetched.delete(src)
      this.negative.add(src)
    }
  }
}
