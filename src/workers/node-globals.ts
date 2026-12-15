// node.workerの依存（memfs等）がモジュール初期化時に参照する
// globalThis.Buffer / process を先に用意する。ESMのimportは巻き上げ
// られるため、node.worker.tsの先頭でこのモジュールをimportすること。
import bufferPackage from 'buffer'

const g = globalThis as unknown as Record<string, unknown>
if (g.Buffer == null) g.Buffer = bufferPackage.Buffer
if (g.process == null) {
  g.process = {
    env: {},
    argv: ['node'],
    cwd: () => '/',
    platform: 'linux',
    nextTick: (cb: (...args: unknown[]) => void, ...args: unknown[]) => {
      queueMicrotask(() => cb(...args))
    },
    version: 'v22.0.0',
    versions: { node: '22.0.0' }
  }
}
if (g.global == null) g.global = globalThis
