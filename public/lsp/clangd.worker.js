// clangd.wasm（@decompme/clangd-wasm-core-small）を実行するclassic Worker。
//
// - clangd.js / clangd.wasm はCDN（unpkg）から遅延ロードする。
//   pthread Worker生成のため clangd.js はblob URL化して importScripts し、
//   mainScriptUrlOrBlob にも同じblob URLを渡す（クロスオリジンWorker生成回避）。
// - sysrootヘッダは YoWASP clang の llvm-resources.tar から include/ だけを
//   抜き出して /sysroot/include へ展開する。
// - LSPメッセージは module.messageBuf（clangd側パッチの入力キュー）へ積み、
//   clangdのstdout（Content-Length形式）をパースしてメインへ返す。
//
// メインとのプロトコル:
//   -> {type:'init', baseURL, sysrootURL, args, files:{path:content}}
//   <- {type:'progress', message} / {type:'ready'} / {type:'error', message}
//   -> {type:'lsp', message}   <- {type:'lsp', message}
//   -> {type:'writeFile', path, content} / {type:'deleteFile', path}

let moduleRef = null
let stage = '初期化前'

// Worker側の環境をメインへ報告する（Safari等でメインとWorkerの
// 隔離・共有メモリ可否がずれる場合の切り分け用）
function reportEnv() {
  const sabGlobal = typeof SharedArrayBuffer !== 'undefined'
  let sab = false
  let sharedMemory = false
  let polyfilled = false
  let probeError = null
  try {
    const memory = new WebAssembly.Memory({ shared: true, initial: 1, maximum: 1 })
    sharedMemory = memory.buffer != null && memory.buffer.byteLength === 65536
    // Safari対策: SABグローバルが無い場合は共有メモリのbuffer.constructorで補う。
    // Emscripten pthreadグルーコードはグローバルSharedArrayBufferを参照するため、
    // clangd.js読み込み前に注入する必要がある
    if (sharedMemory && !sabGlobal) {
      const ctor = memory.buffer.constructor
      if (typeof ctor === 'function') {
        self.SharedArrayBuffer = ctor
        polyfilled = typeof SharedArrayBuffer !== 'undefined'
      }
    }
  } catch (e) {
    probeError = 'WebAssembly.Memory(shared): ' + String(e)
  }
  let sabCloneable = false
  try {
    sab = typeof SharedArrayBuffer !== 'undefined' && new SharedArrayBuffer(4).byteLength === 4
    if (sab) {
      const channel = new MessageChannel()
      channel.port1.postMessage(new SharedArrayBuffer(4))
      channel.port1.close()
      channel.port2.close()
      sabCloneable = true
    }
  } catch (e) {
    probeError = probeError || 'SharedArrayBuffer生成/共有: ' + String(e)
  }
  postMessage({
    type: 'env',
    env: {
      crossOriginIsolated: self.crossOriginIsolated === true,
      sabGlobal,
      sab,
      sharedMemory,
      sabCloneable,
      polyfilled,
      atomicsWait: typeof Atomics !== 'undefined' && typeof Atomics.wait === 'function',
      hardwareConcurrency: self.navigator ? self.navigator.hardwareConcurrency : null,
      probeError
    }
  })
}

function postError(error) {
  postMessage({
    type: 'error',
    message: '[段階: ' + stage + '] ' + String((error && error.stack) || error)
  })
}
let stdoutBuf = []
let stdoutLength = null
let stderrBuf = ''

function parseTar(buf) {
  const files = []
  const decoder = new TextDecoder()
  let offset = 0
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512)
    if (header.every((b) => b === 0)) break
    const name = decoder.decode(header.subarray(0, 100)).replace(/\0.*$/, '')
    const prefix = decoder.decode(header.subarray(345, 500)).replace(/\0.*$/, '')
    const size =
      parseInt(decoder.decode(header.subarray(124, 136)).replace(/\0.*$/, '').trim() || '0', 8) || 0
    const type = String.fromCharCode(header[156])
    if ((type === '0' || type === '\0') && name) {
      files.push({
        name: prefix ? prefix + '/' + name : name,
        data: buf.subarray(offset + 512, offset + 512 + size)
      })
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return files
}

function mkdirs(FS, path) {
  let current = ''
  for (const part of path.split('/').filter(Boolean)) {
    current += '/' + part
    try {
      FS.mkdir(current)
    } catch {
      // 既存なら無視
    }
  }
}

function writeFile(FS, path, content) {
  const dir = path.slice(0, path.lastIndexOf('/'))
  if (dir) mkdirs(FS, dir)
  FS.writeFile(path, content)
}

function onStdoutByte(byte) {
  stdoutBuf.push(byte)
  if (stdoutLength == null) {
    const text = new TextDecoder().decode(new Uint8Array(stdoutBuf))
    if (text.endsWith('\r\n\r\n')) {
      stdoutLength = parseInt(text.split(':')[1].trim(), 10)
      stdoutBuf = []
    }
  } else if (stdoutBuf.length === stdoutLength) {
    const text = new TextDecoder().decode(new Uint8Array(stdoutBuf))
    stdoutBuf = []
    stdoutLength = null
    try {
      postMessage({ type: 'lsp', message: JSON.parse(text) })
    } catch {
      // 壊れたメッセージは捨てる
    }
  }
}

function onStderrByte(byte) {
  stderrBuf += String.fromCharCode(byte)
  if (byte === 10) {
    const line = stderrBuf.trim()
    stderrBuf = ''
    if (line) postMessage({ type: 'stderr', message: line })
  }
}

async function fetchWithProgress(url, label) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${label} の取得に失敗: ${response.status} ${url}`)
  const total = Number(response.headers.get('content-length')) || 0
  if (response.body == null || total === 0) return new Uint8Array(await response.arrayBuffer())
  const reader = response.body.getReader()
  const chunks = []
  let loaded = 0
  let lastPercent = -1
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    loaded += value.length
    const percent = Math.floor((loaded / total) * 100)
    if (percent !== lastPercent) {
      lastPercent = percent
      postMessage({ type: 'progress', message: `${label} をダウンロード中 ${percent}%` })
    }
  }
  const out = new Uint8Array(loaded)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

async function init(msg) {
  reportEnv()
  // メインスレッドでコンパイル済みの Module が渡された場合は、
  // Emscripten グルーの instantiateStreaming(fetch(clangd.wasm)) を
  // 横取りして同じ Module から instantiate する（再起動時の
  // 再ダウンロード・再コンパイル回避。グルーに instantiateWasm
  // フックが無いため）。pthread Worker はグルーが wasmModule を
  // 渡すので影響を受けない
  if (msg.wasmModule != null) {
    const cachedModule = msg.wasmModule
    WebAssembly.instantiateStreaming = async (source, imports) => {
      try {
        const response = await source
        await response?.body?.cancel()
      } catch {
        // 取得失敗でもキャッシュ済み Module で起動できる
      }
      return {
        instance: await WebAssembly.instantiate(cachedModule, imports),
        module: cachedModule
      }
    }
  }
  stage = '資産取得（clangd.js/sysroot）'
  const [jsBytes, tarBytes] = await Promise.all([
    fetchWithProgress(msg.baseURL + '/clangd.js', 'clangd'),
    fetchWithProgress(msg.sysrootURL, 'sysrootヘッダ')
  ])
  // clangd.js（@decompme/clangd-wasm-core-small@23.1.5）のSHA-256照合。
  // バージョンを上げる場合は src/lsp/clangd.ts のURLとこの値を揃えること。
  // clangd.wasm自体はlocateFile経由で取得されるため対象外
  const digest = await crypto.subtle.digest('SHA-256', jsBytes)
  const hex = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  if (hex !== '6ae3c30c81a950c138f27154973cdd16e74f24bd34b2bdd76b469ab00e48feb7') {
    throw new Error('clangd.js のSHA-256が期待値と一致しません（取得物が差し替えられた可能性があります）')
  }
  const blobUrl = URL.createObjectURL(
    new Blob([jsBytes], { type: 'application/javascript' })
  )
  stage = 'clangd.js読み込み（importScripts）'
  importScripts(blobUrl)
  const headerFiles = parseTar(tarBytes).filter((f) => f.name.startsWith('include/'))
  postMessage({ type: 'progress', message: 'clangdを起動中…' })

  const mod = {
    messageBuf: [],
    arguments: msg.args || [],
    mainScriptUrlOrBlob: blobUrl,
    locateFile: (path) => msg.baseURL + '/' + path,
    preRun: [
      (m) => {
        m.FS.init(() => null, onStdoutByte, onStderrByte)
        for (const file of headerFiles) {
          writeFile(m.FS, '/sysroot/' + file.name, file.data)
        }
        for (const [path, content] of Object.entries(msg.files || {})) {
          writeFile(m.FS, path, content)
        }
        // tar全体（約30MB）を指すsubarrayと初期ファイル群を解放する。
        // preRunクロージャがmoduleRef経由で保持し続けるため明示的に切る
        headerFiles.length = 0
        msg.files = null
        mod.preRun = []
      }
    ]
  }
  moduleRef = mod
  stage = 'wasm初期化（createClangdModule、pthread Worker生成含む）'
  // createClangdModule は importScripts した clangd.js が定義するグローバル
  const started = createClangdModule(mod)
  started.then(
    () => {
      stage = '起動完了'
    },
    (error) => postError(error)
  )
  postMessage({ type: 'ready' })
}

onmessage = (event) => {
  const msg = event.data
  if (msg.type === 'init') {
    init(msg).catch((error) => postError(error))
  } else if (msg.type === 'lsp') {
    if (moduleRef != null) moduleRef.messageBuf.push(msg.message)
  } else if (msg.type === 'writeFile') {
    if (moduleRef != null && moduleRef.FS != null) {
      try {
        writeFile(moduleRef.FS, msg.path, msg.content)
      } catch {
        // 書き込み失敗は診断側で見えるので握りつぶす
      }
    }
  } else if (msg.type === 'deleteFile') {
    if (moduleRef != null && moduleRef.FS != null) {
      try {
        moduleRef.FS.unlink(msg.path)
      } catch {
        // 無ければ無視
      }
    }
  }
}
