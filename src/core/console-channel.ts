// ページ上・Worker内のconsoleとエラーを出力チャンネル「console」へ出す。
//
// 実機（特にモバイル）ではブラウザの開発者コンソールが見られないため、
// console.log/error等と未捕捉エラー・unhandledrejection・リソース
// 読み込みエラーをIDE内の出力パネルへ転送する。元のconsole動作は
// 壊さない（ブラウザコンソールにも従来通り出る）。
//
// 捕捉はmain.tsの最初に仕掛け、出力チャンネルが作れる（内蔵拡張の
// activate）まではバッファへ溜めて後から流し込む。Worker側は
// worker-blob.tsが生成Blobの先頭へ捕捉コード（workerConsolePrelude）
// を注入し、{ __codeStaticConsole } メッセージでホストへ転送する。
// 既存プロトコルのハンドラは未知type/id不一致を無視するため競合しない
// （pyrightだけは全メッセージをLSPへ流すため明示ガードを入れている）。
//
// 設定 code-static.console.enabled（既定true）で無効化できる。
import type * as vscode from 'vscode'

export const CONSOLE_CHANNEL_NAME = 'console'
const MAX_BUFFER_LINES = 2000
const MAX_TEXT_LENGTH = 20000
// 洪水対策: 1秒あたりの上限を超えた分は捨て、捨てた件数だけ後で出す
const MAX_LINES_PER_SECOND = 500

interface ConsoleEntry {
  time: Date
  level: string
  source: string
  text: string
}

let channel: vscode.OutputChannel | null = null
let enabled = true
let installed = false
let appending = false
const buffer: ConsoleEntry[] = []
const groupDepth = new Map<string, number>()
let windowStart = 0
let windowCount = 0
let droppedCount = 0

function formatTime(date: Date): string {
  const pad = (value: number, digits = 2): string =>
    String(value).padStart(digits, '0')
  return (
    `${pad(date.getHours())}:${pad(date.getMinutes())}:` +
    `${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
  )
}

function truncate(text: string): string {
  return text.length > MAX_TEXT_LENGTH
    ? `${text.slice(0, MAX_TEXT_LENGTH)}…(省略: 全${text.length}文字)`
    : text
}

/** Errorをstack全体＋causeチェーン付きで整形する。 */
export function formatError(error: unknown, depth = 0): string {
  if (error instanceof Error) {
    const head = `${error.name}: ${error.message}`
    const stack = error.stack
    let text =
      stack != null && stack.includes(error.message) ? stack : `${head}\n${stack ?? ''}`.trimEnd()
    const cause = (error as { cause?: unknown }).cause
    if (cause !== undefined && depth < 5) {
      text += `\nCaused by: ${formatError(cause, depth + 1)}`
    }
    return text
  }
  return formatValue(error, 0, new WeakSet())
}

/** console引数1個を読みやすく整形する（循環参照・深さ上限あり）。 */
export function formatValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>
): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return formatError(value)
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') {
    return `[Function ${value.name || 'anonymous'}]`
  }
  if (value instanceof Date) return value.toISOString()
  if (value instanceof RegExp) return value.toString()
  if (typeof Element !== 'undefined' && value instanceof Element) {
    const id = value.id ? `#${value.id}` : ''
    const cls =
      typeof value.className === 'string' && value.className
        ? `.${value.className.trim().split(/\s+/).join('.')}`
        : ''
    return `<${value.tagName.toLowerCase()}${id}${cls}>`
  }
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView & { length?: number }
    return `${value.constructor.name}(${view.length ?? value.byteLength})`
  }
  if (value instanceof ArrayBuffer) return `ArrayBuffer(${value.byteLength})`
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]'
    if (depth >= 4) return Array.isArray(value) ? '[…]' : '{…}'
    seen.add(value)
    try {
      if (Array.isArray(value)) {
        const items = value
          .slice(0, 100)
          .map((item) => formatValue(item, depth + 1, seen))
        if (value.length > 100) items.push(`…他${value.length - 100}件`)
        return `[${items.join(', ')}]`
      }
      if (value instanceof Map) {
        const items = [...value.entries()]
          .slice(0, 50)
          .map(
            ([k, v]) =>
              `${formatValue(k, depth + 1, seen)} => ${formatValue(v, depth + 1, seen)}`
          )
        return `Map(${value.size}) {${items.join(', ')}}`
      }
      if (value instanceof Set) {
        const items = [...value.values()]
          .slice(0, 50)
          .map((item) => formatValue(item, depth + 1, seen))
        return `Set(${value.size}) {${items.join(', ')}}`
      }
      const entries = Object.entries(value as Record<string, unknown>).slice(0, 50)
      const body = entries
        .map(([k, v]) => `${k}: ${formatValue(v, depth + 1, seen)}`)
        .join(', ')
      const name = value.constructor?.name
      const prefix = name != null && name !== 'Object' ? `${name} ` : ''
      return `${prefix}{${body}}`
    } catch {
      return String(value)
    } finally {
      seen.delete(value)
    }
  }
  return String(value)
}

/** console引数列をprintf形式（%s等）対応で1文字列へ整形する。 */
export function formatConsoleArgs(args: unknown[]): string {
  if (args.length === 0) return ''
  const [first, ...rest] = args
  if (typeof first !== 'string' || !/%[sdifoOc%]/.test(first)) {
    return args.map((arg) => formatValue(arg, 0, new WeakSet())).join(' ')
  }
  let index = 0
  const text = first.replace(/%([sdifoOc%])/g, (match, spec: string) => {
    if (spec === '%') return '%'
    if (index >= rest.length) return match
    const arg = rest[index++]
    switch (spec) {
      case 's':
        return formatValue(arg, 0, new WeakSet())
      case 'd':
      case 'i':
        return String(Math.trunc(Number(arg)))
      case 'f':
        return String(Number(arg))
      case 'c':
        return ''
      default:
        return formatValue(arg, 0, new WeakSet())
    }
  })
  const extra = rest
    .slice(index)
    .map((arg) => formatValue(arg, 0, new WeakSet()))
  return extra.length > 0 ? `${text} ${extra.join(' ')}` : text
}

function renderEntry(entry: ConsoleEntry): string {
  const depth = groupDepth.get(entry.source) ?? 0
  const indent = '  '.repeat(Math.min(depth, 10))
  const level = entry.level.toUpperCase().padEnd(5)
  const lines = truncate(entry.text).split('\n')
  return lines
    .map((line, i) =>
      i === 0
        ? `[${formatTime(entry.time)}] [${level}] [${entry.source}] ${indent}${line}`
        : `${indent}    ${line}`
    )
    .join('\n')
}

function appendEntry(entry: ConsoleEntry): void {
  if (!enabled || appending) return
  if (entry.level === 'group' || entry.level === 'groupCollapsed') {
    groupDepth.set(entry.source, (groupDepth.get(entry.source) ?? 0) + 1)
  } else if (entry.level === 'groupEnd') {
    groupDepth.set(
      entry.source,
      Math.max(0, (groupDepth.get(entry.source) ?? 0) - 1)
    )
    return
  }
  const now = Date.now()
  if (now - windowStart >= 1000) {
    if (droppedCount > 0 && channel != null) {
      channel.appendLine(
        `[${formatTime(new Date())}] [WARN ] [console] 洪水対策で${droppedCount}行を省略しました`
      )
      droppedCount = 0
    }
    windowStart = now
    windowCount = 0
  }
  if (++windowCount > MAX_LINES_PER_SECOND) {
    droppedCount++
    return
  }
  if (channel == null) {
    buffer.push(entry)
    if (buffer.length > MAX_BUFFER_LINES) {
      buffer.splice(0, buffer.length - MAX_BUFFER_LINES)
    }
    return
  }
  appending = true
  try {
    channel.appendLine(renderEntry(entry))
  } catch {
    // 出力チャンネル側の失敗でページを壊さない
  } finally {
    appending = false
  }
}

const lastWorkerErrorAt = new Map<string, number>()

/** Workerから転送されたconsole／エラーを出力する。 */
export function appendWorkerConsole(
  source: string,
  level: string,
  text: string
): void {
  if (level === 'error') lastWorkerErrorAt.set(source, Date.now())
  appendEntry({ time: new Date(), level, source, text })
}

/**
 * ホスト側で受けるWorkerのerrorイベント（読み込み失敗等、Worker内
 * 捕捉が届かない場合）を出力する。Worker内捕捉で既に出した直後の
 * 同一エラーは二重に出さない。
 */
export function attachWorkerErrorForwarding(
  worker: Worker,
  source: string
): void {
  worker.addEventListener('error', (event) => {
    if (Date.now() - (lastWorkerErrorAt.get(source) ?? 0) < 1000) return
    appendWorkerConsole(
      source,
      'error',
      `Workerエラー: ${event.message || '(詳細不明)'} (${event.filename}:${event.lineno}:${event.colno})`
    )
  })
}

export interface WorkerConsoleMessage {
  __codeStaticConsole: { level: string; text: string }
}

export function isWorkerConsoleMessage(
  data: unknown
): data is WorkerConsoleMessage {
  return (
    data != null &&
    typeof data === 'object' &&
    '__codeStaticConsole' in data &&
    typeof (data as WorkerConsoleMessage).__codeStaticConsole?.text === 'string'
  )
}

/**
 * Workerのconsole転送メッセージを購読して出力チャンネルへ流す。
 * 既存ハンドラ（onmessage代入等）とは独立したaddEventListenerで受ける。
 */
export function attachWorkerConsoleForwarding(
  worker: Worker,
  source: string
): void {
  worker.addEventListener('message', (event: MessageEvent) => {
    if (isWorkerConsoleMessage(event.data)) {
      // 後から登録される既存プロトコルのハンドラへ未知メッセージを
      // 渡さない（VSCode内部Workerのプロトコルが壊れるため）。
      // 本リスナーはWorker生成直後に登録されるので先に呼ばれる
      event.stopImmediatePropagation()
      const { level, text } = event.data.__codeStaticConsole
      appendWorkerConsole(source, level, text)
    }
  })
}

const counts = new Map<string, number>()
const timers = new Map<string, number>()

/**
 * メインスレッドのconsoleとエラーを捕捉する。main.tsの最初に呼ぶ。
 * 元のconsoleメソッドは必ず先に呼ぶためブラウザコンソール表示は不変。
 */
export function installConsoleCapture(): void {
  if (installed) return
  installed = true
  const target = console as unknown as Record<string, unknown>
  const wrap = (
    name: string,
    level: string,
    describe?: (args: unknown[]) => string | null
  ): void => {
    const original = target[name]
    if (typeof original !== 'function') return
    target[name] = (...args: unknown[]) => {
      const result = (original as (...a: unknown[]) => unknown).apply(
        console,
        args
      )
      try {
        const text = describe ? describe(args) : formatConsoleArgs(args)
        if (text != null) {
          appendEntry({ time: new Date(), level, source: 'main', text })
        }
      } catch {
        // 整形失敗で呼び出し元を壊さない
      }
      return result
    }
  }
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    wrap(level, level)
  }
  wrap('trace', 'trace', (args) => {
    const stack = new Error().stack ?? ''
    const frames = stack.split('\n').slice(2).join('\n')
    const head = formatConsoleArgs(args)
    return frames ? `${head}\n${frames}` : head
  })
  wrap('assert', 'error', (args) =>
    args[0] ? null : `Assertion failed: ${formatConsoleArgs(args.slice(1))}`
  )
  wrap('count', 'log', (args) => {
    const label = String(args[0] ?? 'default')
    const count = (counts.get(label) ?? 0) + 1
    counts.set(label, count)
    return `${label}: ${count}`
  })
  wrap('countReset', 'log', (args) => {
    counts.delete(String(args[0] ?? 'default'))
    return null
  })
  wrap('time', 'log', (args) => {
    timers.set(String(args[0] ?? 'default'), performance.now())
    return null
  })
  const timeText = (args: unknown[], end: boolean): string | null => {
    const label = String(args[0] ?? 'default')
    const start = timers.get(label)
    if (start == null) return null
    if (end) timers.delete(label)
    const elapsed = (performance.now() - start).toFixed(3)
    const extra = formatConsoleArgs(args.slice(1))
    return `${label}: ${elapsed} ms${extra ? ` ${extra}` : ''}`
  }
  wrap('timeLog', 'log', (args) => timeText(args, false))
  wrap('timeEnd', 'log', (args) => timeText(args, true))
  wrap('group', 'group')
  wrap('groupCollapsed', 'groupCollapsed')
  wrap('groupEnd', 'groupEnd', () => '')
  wrap('table', 'log')
  wrap('dir', 'log')
  wrap('dirxml', 'log')
  wrap('clear', 'log', () => '--- console.clear ---')

  window.addEventListener(
    'error',
    (event) => {
      try {
        const targetElement = event.target as EventTarget | null
        if (targetElement != null && targetElement !== window) {
          // リソース読み込みエラー（script/link/img等、バブリングしない）
          const element = targetElement as HTMLElement & {
            src?: string
            href?: string
          }
          const url = element.src ?? element.href ?? ''
          appendEntry({
            time: new Date(),
            level: 'error',
            source: 'main',
            text: `リソース読み込みエラー: <${element.tagName?.toLowerCase() ?? '?'}> ${url}`
          })
          return
        }
        const errorEvent = event as ErrorEvent
        const detail =
          errorEvent.error != null
            ? formatError(errorEvent.error)
            : `${errorEvent.message} (${errorEvent.filename}:${errorEvent.lineno}:${errorEvent.colno})`
        appendEntry({
          time: new Date(),
          level: 'error',
          source: 'main',
          text: `未捕捉エラー: ${detail}`
        })
      } catch {
        // 捕捉側の失敗で元のエラー処理を壊さない
      }
    },
    true
  )
  window.addEventListener('unhandledrejection', (event) => {
    try {
      appendEntry({
        time: new Date(),
        level: 'error',
        source: 'main',
        text: `未処理のPromise拒否: ${formatError(event.reason)}`
      })
    } catch {
      // 同上
    }
  })
}

/**
 * 出力チャンネル「console」を作り、バッファ分を流し込む。
 * 内蔵拡張coreのactivateから呼ぶ。設定変更にも追従する。
 */
export function attachConsoleChannel(
  api: typeof vscode
): vscode.Disposable[] {
  const applyConfig = (): void => {
    enabled = api.workspace
      .getConfiguration('code-static.console')
      .get<boolean>('enabled', true)
    if (!enabled) buffer.length = 0
  }
  applyConfig()
  channel ??= api.window.createOutputChannel(CONSOLE_CHANNEL_NAME)
  if (enabled) {
    for (const entry of buffer.splice(0)) {
      channel.appendLine(renderEntry(entry))
    }
  } else {
    buffer.length = 0
  }
  return [
    api.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('code-static.console')) applyConfig()
    })
  ]
}

/**
 * Worker生成Blobの先頭へ注入する捕捉コード（自己完結JS）。
 * console各メソッドと未捕捉エラー・unhandledrejectionを
 * { __codeStaticConsole: { level, text } } でホストへ転送する。
 * 元のconsoleは先に呼ぶ。整形はホスト側formatValueと同等（簡易版）。
 */
export function workerConsolePrelude(): string {
  return `(() => {
  if (globalThis.__codeStaticConsoleInstalled) return;
  globalThis.__codeStaticConsoleInstalled = true;
  const post = (level, text) => {
    try {
      globalThis.postMessage({ __codeStaticConsole: { level, text: String(text).slice(0, ${MAX_TEXT_LENGTH}) } });
    } catch {}
  };
  const fmtError = (error, depth) => {
    if (error instanceof Error) {
      let text = error.stack && error.stack.includes(error.message)
        ? error.stack
        : error.name + ': ' + error.message + (error.stack ? '\\n' + error.stack : '');
      if (error.cause !== undefined && depth < 5) {
        text += '\\nCaused by: ' + fmtError(error.cause, depth + 1);
      }
      return text;
    }
    return fmt(error, 0, new WeakSet());
  };
  const fmt = (value, depth, seen) => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return fmtError(value, 0);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (typeof value === 'bigint') return String(value) + 'n';
    if (typeof value === 'symbol') return value.toString();
    if (typeof value === 'function') return '[Function ' + (value.name || 'anonymous') + ']';
    if (value instanceof Date) return value.toISOString();
    if (value instanceof RegExp) return value.toString();
    if (ArrayBuffer.isView(value)) return value.constructor.name + '(' + (value.length ?? value.byteLength) + ')';
    if (value instanceof ArrayBuffer) return 'ArrayBuffer(' + value.byteLength + ')';
    if (typeof value === 'object') {
      if (seen.has(value)) return '[Circular]';
      if (depth >= 4) return Array.isArray(value) ? '[…]' : '{…}';
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          const items = value.slice(0, 100).map((item) => fmt(item, depth + 1, seen));
          if (value.length > 100) items.push('…他' + (value.length - 100) + '件');
          return '[' + items.join(', ') + ']';
        }
        if (value instanceof Map) {
          const items = [...value.entries()].slice(0, 50).map(([k, v]) => fmt(k, depth + 1, seen) + ' => ' + fmt(v, depth + 1, seen));
          return 'Map(' + value.size + ') {' + items.join(', ') + '}';
        }
        if (value instanceof Set) {
          const items = [...value.values()].slice(0, 50).map((item) => fmt(item, depth + 1, seen));
          return 'Set(' + value.size + ') {' + items.join(', ') + '}';
        }
        const body = Object.entries(value).slice(0, 50).map(([k, v]) => k + ': ' + fmt(v, depth + 1, seen)).join(', ');
        const name = value.constructor && value.constructor.name;
        return (name && name !== 'Object' ? name + ' ' : '') + '{' + body + '}';
      } catch {
        return String(value);
      } finally {
        seen.delete(value);
      }
    }
    return String(value);
  };
  const fmtArgs = (args) => {
    if (args.length === 0) return '';
    const [first, ...rest] = args;
    if (typeof first !== 'string' || !/%[sdifoOc%]/.test(first)) {
      return args.map((arg) => fmt(arg, 0, new WeakSet())).join(' ');
    }
    let index = 0;
    const text = first.replace(/%([sdifoOc%])/g, (match, spec) => {
      if (spec === '%') return '%';
      if (index >= rest.length) return match;
      const arg = rest[index++];
      if (spec === 'd' || spec === 'i') return String(Math.trunc(Number(arg)));
      if (spec === 'f') return String(Number(arg));
      if (spec === 'c') return '';
      return fmt(arg, 0, new WeakSet());
    });
    const extra = rest.slice(index).map((arg) => fmt(arg, 0, new WeakSet()));
    return extra.length > 0 ? text + ' ' + extra.join(' ') : text;
  };
  const counts = new Map();
  const timers = new Map();
  const wrap = (name, level, describe) => {
    const original = console[name];
    if (typeof original !== 'function') return;
    console[name] = (...args) => {
      const result = original.apply(console, args);
      try {
        const text = describe ? describe(args) : fmtArgs(args);
        if (text != null) post(level, text);
      } catch {}
      return result;
    };
  };
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) wrap(level, level);
  wrap('trace', 'trace', (args) => {
    const frames = (new Error().stack || '').split('\\n').slice(2).join('\\n');
    const head = fmtArgs(args);
    return frames ? head + '\\n' + frames : head;
  });
  wrap('assert', 'error', (args) => args[0] ? null : 'Assertion failed: ' + fmtArgs(args.slice(1)));
  wrap('count', 'log', (args) => {
    const label = String(args[0] ?? 'default');
    const count = (counts.get(label) ?? 0) + 1;
    counts.set(label, count);
    return label + ': ' + count;
  });
  wrap('countReset', 'log', (args) => { counts.delete(String(args[0] ?? 'default')); return null; });
  wrap('time', 'log', (args) => { timers.set(String(args[0] ?? 'default'), performance.now()); return null; });
  const timeText = (args, end) => {
    const label = String(args[0] ?? 'default');
    const start = timers.get(label);
    if (start == null) return null;
    if (end) timers.delete(label);
    const extra = fmtArgs(args.slice(1));
    return label + ': ' + (performance.now() - start).toFixed(3) + ' ms' + (extra ? ' ' + extra : '');
  };
  wrap('timeLog', 'log', (args) => timeText(args, false));
  wrap('timeEnd', 'log', (args) => timeText(args, true));
  wrap('group', 'group');
  wrap('groupCollapsed', 'groupCollapsed');
  wrap('groupEnd', 'groupEnd', () => '');
  wrap('table', 'log');
  wrap('dir', 'log');
  wrap('dirxml', 'log');
  wrap('clear', 'log', () => '--- console.clear ---');
  globalThis.addEventListener('error', (event) => {
    const detail = event.error != null
      ? fmtError(event.error, 0)
      : event.message + ' (' + event.filename + ':' + event.lineno + ':' + event.colno + ')';
    post('error', '未捕捉エラー: ' + detail);
  });
  globalThis.addEventListener('unhandledrejection', (event) => {
    post('error', '未処理のPromise拒否: ' + fmtError(event.reason, 0));
  });
})();
`
}
