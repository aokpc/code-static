// manコマンド（rootfs内のmanページ表示）。
//
// man-db / groff は使わない（maintainer scriptを実行しないため
// man-dbを入れても索引は作られず、groff一式は重い）。rootfsの
// usr/share/man/man<節>/<名前>.<節>[.gz] を直接探し、roff（man
// マクロ）の最小整形でプレーンテキスト化して表示する。
// apt / dpkgで入れたパッケージ同梱のmanページがそのまま読める。
// .so による別ページ参照（alternatives等）は辿る。
import { t } from '../i18n'
import { decompressCapped } from '../core/integrity'
import type { ExternalContext } from '../shell/shell'
import { ROOTFS_DIR } from '../shell/tool-protocol'
import { zenfsPromises } from '../core/vfs'

/** 探索するmanルート（rootfs相対。MANPATH環境変数で上書き可） */
const DEFAULT_MAN_ROOTS = ['usr/local/share/man', 'usr/share/man', 'share/man']
const SECTIONS = ['1', '8', '6', '2', '3', '4', '5', '7', '9', '0', 'n', 'l']
const MAX_MAN_BYTES = 16 * 1024 * 1024

interface ManPage {
  /** ゲストパス表記（/usr/share/man/man1/sl.1.gz） */
  guestPath: string
  /** ZenFS上の実パス */
  path: string
  section: string
}

function manRoots(ctx: ExternalContext): string[] {
  const manpath = ctx.env.MANPATH
  if (manpath != null && manpath.trim() !== '') {
    // MANPATHはゲストパス（/usr/share/man）でもrootfs実パスでも受ける
    return manpath
      .split(':')
      .map((entry) => entry.trim().replace(/\/+$/, ''))
      .filter((entry) => entry !== '')
      .map((entry) =>
        entry.startsWith(`${ROOTFS_DIR}/`)
          ? entry.slice(ROOTFS_DIR.length + 1)
          : entry.replace(/^\//, '')
      )
  }
  return DEFAULT_MAN_ROOTS
}

async function findManPage(
  ctx: ExternalContext,
  name: string,
  section: string | null
): Promise<ManPage | null> {
  if (name.includes('/') || name.includes('\0')) return null
  const sections = section != null ? [section] : SECTIONS
  for (const root of manRoots(ctx)) {
    for (const sec of sections) {
      for (const suffix of ['', '.gz']) {
        const rel = `${root}/man${sec}/${name}.${sec}${suffix}`
        const path = `${ROOTFS_DIR}/${rel}`
        const stat = await zenfsPromises.stat(path).catch(() => null)
        if (stat?.isFile()) {
          return { guestPath: `/${rel}`, path, section: sec }
        }
      }
    }
  }
  return null
}

/** manページ本文を読む（.gz展開・.so参照の追跡付き）。 */
async function readManText(page: ManPage, depth = 0): Promise<string> {
  const bytes = new Uint8Array(await zenfsPromises.readFile(page.path))
  const raw = page.path.endsWith('.gz')
    ? await decompressCapped(bytes, 'gzip', MAX_MAN_BYTES, t('man.gzipLabel'))
    : bytes
  const text = new TextDecoder().decode(raw)
  // .so man1/foo.1 形式の参照だけのページは参照先を読む
  const so = /^\.so\s+(\S+)\s*$/m.exec(text)
  if (so != null && depth < 4 && text.trim().split('\n').length <= 3) {
    const target = so[1].replace(/^\//, '')
    for (const root of DEFAULT_MAN_ROOTS) {
      for (const suffix of ['', '.gz']) {
        const rel = target.endsWith('.gz') ? target : `${target}${suffix}`
        const path = `${ROOTFS_DIR}/${root}/${rel}`
        const stat = await zenfsPromises.stat(path).catch(() => null)
        if (stat?.isFile()) {
          return readManText(
            { guestPath: `/${root}/${rel}`, path, section: page.section },
            depth + 1
          )
        }
      }
    }
  }
  return text
}

// --- roff（manマクロ）の最小整形 ---

/** インラインエスケープを落とす（\fB等のフォント、\-、\&、\(xx等）。 */
function stripInline(text: string): string {
  return text
    .replace(/\\f(?:\[[^\]]*\]|.)/g, '')
    .replace(/\\s[+-]?\d+/g, '')
    .replace(/\\\((..)/g, (_m, name: string) => {
      const map: Record<string, string> = {
        'aq': "'",
        'dq': '"',
        'lq': '"',
        'rq': '"',
        'bu': '•',
        'em': '—',
        'en': '–',
        'hy': '-',
        'mi': '-',
        'co': '(C)',
        'rg': '(R)',
        'tm': '(TM)',
        '...': '...'
      }
      return map[name] ?? ''
    })
    .replace(/\\-/g, '-')
    .replace(/\\&/g, '')
    .replace(/\\e/g, '\\')
    .replace(/\\ /g, ' ')
    .replace(/\\~/g, ' ')
    .replace(/\\[.*]/g, '')
    .replace(/\\./g, '')
}

/** マクロ引数を分解する（引用符対応の簡易版）。 */
function macroArgs(rest: string): string[] {
  const args: string[] = []
  const re = /"([^"]*)"|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(rest)) != null) {
    args.push(match[1] ?? match[2])
  }
  return args
}

const FONT_MACROS = new Set([
  'B', 'I', 'BI', 'IB', 'BR', 'RB', 'IR', 'RI', 'SM', 'SB'
])

/**
 * roffをプレーンテキストへ整形する。段落・見出し・字下げ・
 * 整形済みブロック（.nf/.EX）を扱う最小実装で、表（tbl）や
 * 数式（eqn）は素のテキストとして出す。
 */
export function formatManPage(roff: string): string {
  const out: string[] = []
  let indent = 0
  let preformatted = false
  let pendingBlank = false
  const push = (line: string) => {
    if (pendingBlank && out.length > 0 && line !== '') out.push('')
    pendingBlank = false
    out.push(line)
  }
  const blank = () => {
    pendingBlank = true
  }
  const body = (text: string) => {
    const cleaned = stripInline(text)
    if (preformatted) {
      push(' '.repeat(indent + 2) + cleaned)
      return
    }
    if (cleaned.trim() === '') {
      blank()
      return
    }
    // 通常段落は字下げだけ付けてそのまま（折り返しは端末任せ）
    push(' '.repeat(indent + 2) + cleaned.trim())
  }

  for (const rawLine of roff.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (!line.startsWith('.') && !line.startsWith("'")) {
      body(line)
      continue
    }
    const macroMatch = /^[.']\s*([A-Za-z][A-Za-z0-9]*)\s*(.*)$/.exec(line)
    if (macroMatch == null) continue // コメント（.\"）等
    const macro = macroMatch[1]
    const rest = macroMatch[2]
    const args = macroArgs(rest)
    switch (macro) {
      case 'TH': {
        const title = args[0] ?? ''
        const section = args[1] ?? ''
        blank()
        push(`${title}(${section})`)
        blank()
        break
      }
      case 'SH':
      case 'SS': {
        blank()
        push(stripInline(args.join(' ')).toUpperCase())
        blank()
        indent = 0
        break
      }
      case 'PP':
      case 'P':
      case 'LP':
      case 'sp':
        blank()
        break
      case 'TP':
      case 'IP':
      case 'HP': {
        blank()
        if (args.length > 0 && macro === 'IP') {
          push(' '.repeat(indent + 2) + stripInline(args.join(' ')))
        }
        indent = 4
        break
      }
      case 'RS':
        indent += 4
        break
      case 'RE':
        indent = Math.max(0, indent - 4)
        break
      case 'nf':
      case 'EX':
        preformatted = true
        break
      case 'fi':
      case 'EE':
        preformatted = false
        break
      case 'br':
        break
      case 'in': {
        const value = parseInt(args[0] ?? '', 10)
        if (!Number.isNaN(value)) indent = Math.max(0, value)
        break
      }
      default:
        if (FONT_MACROS.has(macro)) {
          body(args.join(' '))
        } else if (macro === 'SY' || macro === 'YS' || macro === 'OP') {
          body(args.join(' '))
        }
        // .de/.ds/.nr/.if等の定義・制御系は出さない
        break
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

export async function manCommand(ctx: ExternalContext): Promise<number> {
  const args = ctx.args
  let section: string | null = null
  let whereOnly = false
  const names: string[] = []
  for (const arg of args) {
    if (arg === '--help' || arg === '-h') {
      ctx.write(t('man.help'))
      return 0
    }
    if (arg === '-w' || arg === '--where' || arg === '--path') {
      whereOnly = true
      continue
    }
    if (/^[0-9][a-z]*$/.test(arg) && names.length === 0) {
      section = arg
      continue
    }
    if (arg.startsWith('-')) {
      ctx.writeErr(t('man.unsupportedOption', { option: arg }))
      return 2
    }
    names.push(arg)
  }
  if (names.length === 0) {
    ctx.writeErr(t('man.usage'))
    return 2
  }
  let code = 0
  for (const name of names) {
    const page = await findManPage(ctx, name, section)
    if (page == null) {
      ctx.writeErr(t('man.notFound', { name }))
      code = 1
      continue
    }
    if (whereOnly) {
      ctx.write(`${page.guestPath}\n`)
      continue
    }
    try {
      ctx.write(formatManPage(await readManText(page)))
    } catch (e) {
      ctx.writeErr(
        `man: ${name}: ${e instanceof Error ? e.message : String(e)}\n`
      )
      code = 1
    }
  }
  return code
}
