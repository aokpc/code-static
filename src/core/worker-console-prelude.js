// @ts-check
// Worker生成Blobの先頭へ注入する捕捉コード（自己完結JS）。
// ホスト側TSから ?raw import で読み込む。
(() => {
  if (globalThis.__codeStaticConsoleInstalled) return;
  globalThis.__codeStaticConsoleInstalled = true;
  const post = (level, text) => {
    try {
      globalThis.postMessage({ __codeStaticConsole: { level, text: String(text).slice(0, 20000) } });
    } catch {}
  };
  const fmtError = (error, depth) => {
    if (error instanceof Error) {
      let text = error.stack && error.stack.includes(error.message)
        ? error.stack
        : error.name + ': ' + error.message + (error.stack ? '\n' + error.stack : '');
      if (error.cause !== undefined && depth < 5) {
        text += '\nCaused by: ' + fmtError(error.cause, depth + 1);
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
    if (ArrayBuffer.isView(value)) return value.constructor.name + '(' + (/** @type {any} */ (value).length ?? value.byteLength) + ')';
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
    const frames = (new Error().stack || '').split('\n').slice(2).join('\n');
    const head = fmtArgs(args);
    return frames ? head + '\n' + frames : head;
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
