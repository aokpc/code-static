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
  const [jsBytes, tarBytes] = await Promise.all([
    fetchWithProgress(msg.baseURL + '/clangd.js', 'clangd'),
    fetchWithProgress(msg.sysrootURL, 'sysrootヘッダ')
  ])
  const blobUrl = URL.createObjectURL(
    new Blob([jsBytes], { type: 'application/javascript' })
  )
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
  // createClangdModule は importScripts した clangd.js が定義するグローバル
  const started = createClangdModule(mod)
  started.catch((error) => {
    postMessage({
      type: 'error',
      message: String((error && error.stack) || error)
    })
  })
  postMessage({ type: 'ready' })
}

onmessage = (event) => {
  const msg = event.data
  if (msg.type === 'init') {
    init(msg).catch((error) => {
      postMessage({
        type: 'error',
        message: String((error && error.stack) || error)
      })
    })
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
