// ESMローダ（legacy node.worker.ts の ESM 実装を avfs へ移行）。
//
// acornで解析し、import指定子をBlob URLへ書き換えてネイティブ
// importで実行する。変換はacornのAST位置に基づく文字列置換のみで、
// export構文自体は残すためlive bindingが保たれる。
// - CJS/builtin/JSON依存: 相互運用Blob（default=module.exports、
//   named=キー列挙）を生成する
// - 循環参照: 作成中のモジュールへの参照はシムBlob（export名の
//   let束縛）へ向け、実モジュール読み込み後に値を流し込む。
//   循環先を評価中に読むとundefinedになる（TDZとは異なる近似）
// - 動的import()はglobalThis.__avfsDynamicImportへ書き換え、
//   CJS内でも相対・bare・node:指定子を解決できるようにする
// - import.metaはglobalThis.__avfsImportMeta(filename)へ書き換える
// - TS（.mts/.ts/.tsx/.jsx）は esbuild-wasm で都度変換する
//   （node-typescript.js を動的 import。事前変換キャッシュが
//   あればそちらを使う）
import * as acorn from 'acorn'
import { cachedTransform, isTypeScriptFile } from './node-ts-cache.js'

const decoder = new TextDecoder()

// ブラウザ Worker では Blob URL、Node 上の単体テストでは
// blob: import が使えないため data: URL を使う
function moduleUrl(source) {
  if (typeof WorkerGlobalScope !== 'undefined') {
    return URL.createObjectURL(
      new Blob([source], { type: 'text/javascript' }))
  }
  const bytes = new TextEncoder().encode(source)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return `data:text/javascript;base64,${btoa(binary)}`
}
const IDENT_RE = /^[A-Za-z_$][\w$]*$/

function walkAst(node, visit) {
  if (node == null || typeof node !== 'object') return
  if (typeof node.type === 'string') visit(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) walkAst(item, visit)
    } else if (value != null && typeof value === 'object') {
      walkAst(value, visit)
    }
  }
}

function applyEdits(source, edits) {
  let out = source
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
  }
  return out
}

/** 動的import()の書き換え用editを集める（CJS/ESM共通）。 */
function dynamicImportEdits(ast, source, filename) {
  const edits = []
  walkAst(ast, (node) => {
    if (node.type !== 'ImportExpression') return
    const sourceNode = node.source
    const specText = source.slice(sourceNode.start, sourceNode.end)
    edits.push({
      start: node.start,
      end: node.end,
      text: `globalThis.__avfsDynamicImport((${specText}), ${JSON.stringify(filename)})`
    })
  })
  return edits
}

/** CJSソースの動的import()だけを書き換える。解析失敗時は原文のまま。 */
export function rewriteDynamicImport(source, filename) {
  if (!source.includes('import')) return source
  try {
    const ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: false
    })
    const edits = dynamicImportEdits(ast, source, filename)
    return edits.length > 0 ? applyEdits(source, edits) : source
  } catch {
    return source
  }
}

export function createEsmLoader(
  { fsSync, builtins, moduleSystem, path, onBuiltinAccess }) {
  const esmCache = new Map() // filename -> record
  const blobCache = new Map() // cacheKey -> blob URL
  const registry = new Map() // token -> value
  let tokenSeq = 0

  const readText = (filename) => decoder.decode(fsSync.readFile(filename))
  const readJson = (p) => {
    try { return JSON.parse(readText(p)) } catch { return null }
  }

  function nearestPackageJson(dir) {
    let current = dir
    for (;;) {
      const pkg = readJson(`${current === '/' ? '' : current}/package.json`)
      if (pkg != null) return { dir: current, pkg }
      if (current === '/') return null
      current = path.dirname(current)
    }
  }

  function moduleTypeOf(filename) {
    if (filename.endsWith('.mjs') || filename.endsWith('.mts')) return 'esm'
    if (filename.endsWith('.cjs') || filename.endsWith('.cts')) return 'cjs'
    if (filename.endsWith('.json')) return 'json'
    if (
      filename.endsWith('.js') ||
      filename.endsWith('.ts') ||
      filename.endsWith('.tsx') ||
      filename.endsWith('.jsx')
    ) {
      const nearest = nearestPackageJson(path.dirname(filename))
      return nearest?.pkg.type === 'module' ? 'esm' : 'cjs'
    }
    return 'cjs'
  }

  // 指定子解決は moduleSystem（CJS と共通の exports/imports/
  // node_modules 探索）に import 条件で委ねる
  function resolveSpecifier(request, parentDir) {
    if (request.startsWith('data:')) {
      const e = new Error(
        'ERR_NOT_SUPPORTED: data: URL の import は未対応')
      e.code = 'ERR_NOT_SUPPORTED'
      throw e
    }
    const name = request.startsWith('file://')
      ? decodeURIComponent(new URL(request).pathname)
      : request
    try {
      const r = moduleSystem.resolve(name, parentDir, 'import')
      if (r.builtin) return { kind: 'builtin', name: r.builtin }
      return { kind: 'file', filename: r.filename }
    } catch (e) {
      if (e?.code === 'MODULE_NOT_FOUND') {
        const err = new Error(
          `Cannot find module '${request}' imported from ${parentDir}`)
        err.code = 'ERR_MODULE_NOT_FOUND'
        throw err
      }
      throw e
    }
  }

  /** CJS/builtin/JSONの相互運用Blob URLを作る（キャッシュ付き）。 */
  function interopBlobUrl(cacheKey, value) {
    const cached = blobCache.get(cacheKey)
    if (cached != null) return cached
    const token = `t${tokenSeq++}`
    registry.set(token, value)
    const keys =
      value != null && (typeof value === 'object' || typeof value === 'function')
        ? Object.keys(value).filter(
            (k) => IDENT_RE.test(k) && k !== 'default'
          )
        : []
    const lines = [
      `const __m = globalThis.__avfsEsmRegistry.get(${JSON.stringify(token)})`,
      'export default __m',
      ...keys.map((k) => `export const ${k} = __m[${JSON.stringify(k)}]`)
    ]
    const url = moduleUrl(lines.join('\n'))
    blobCache.set(cacheKey, url)
    return url
  }

  function collectPatternNames(node, out) {
    switch (node.type) {
      case 'Identifier':
        out.add(node.name)
        break
      case 'ObjectPattern':
        for (const prop of node.properties) {
          collectPatternNames(
            prop.type === 'RestElement' ? prop.argument : prop.value, out)
        }
        break
      case 'ArrayPattern':
        for (const el of node.elements) {
          if (el != null) collectPatternNames(el, out)
        }
        break
      case 'RestElement':
        collectPatternNames(node.argument, out)
        break
      case 'AssignmentPattern':
        collectPatternNames(node.left, out)
        break
    }
  }

  function parseEsm(source, filename) {
    try {
      return acorn.parse(source, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        allowHashBang: true
      })
    } catch (e) {
      throw new Error(
        `${filename}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  function collectExportNames(ast, filename, visited) {
    const names = new Set()
    for (const node of ast.body) {
      if (node.type === 'ExportDefaultDeclaration') {
        names.add('default')
      } else if (node.type === 'ExportNamedDeclaration') {
        const declaration = node.declaration
        if (declaration != null) {
          if (declaration.type === 'VariableDeclaration') {
            for (const decl of declaration.declarations) {
              collectPatternNames(decl.id, names)
            }
          } else if (declaration.id != null) {
            names.add(declaration.id.name)
          }
        }
        for (const spec of node.specifiers) {
          const exported = spec.exported
          names.add(
            exported.type === 'Identifier'
              ? exported.name
              : String(exported.value)
          )
        }
      } else if (node.type === 'ExportAllDeclaration') {
        const exported = node.exported
        if (exported != null) {
          names.add(exported.name)
        } else {
          // export * from '...' は依存先の名前を辿る（default除く）
          const spec = node.source.value
          try {
            const resolved = resolveSpecifier(spec, path.dirname(filename))
            if (resolved.kind === 'file' && !visited.has(resolved.filename)) {
              visited.add(resolved.filename)
              if (moduleTypeOf(resolved.filename) === 'esm') {
                const depNames = collectExportNames(
                  parseEsm(readText(resolved.filename), resolved.filename),
                  resolved.filename,
                  visited
                )
                for (const name of depNames) {
                  if (name !== 'default') names.add(name)
                }
              }
            }
          } catch {
            // 解決できない場合は本体の読み込み時にエラーになる
          }
        }
      }
    }
    return names
  }

  function shimBlobUrl(record) {
    if (record.shimUrl != null) return record.shimUrl
    const names = [...record.exportNames].filter((n) => IDENT_RE.test(n))
    const lines = []
    const bindings = names.map((name, i) => {
      lines.push(`let __v${i}`)
      return `__v${i} as ${name}`
    })
    if (bindings.length > 0) lines.push(`export { ${bindings.join(', ')} }`)
    lines.push(
      `export function __avfsSet(ns) { ${names
        .map((name, i) => `__v${i} = ns[${JSON.stringify(name)}]`)
        .join('; ')} }`
    )
    record.shimUrl = moduleUrl(lines.join('\n'))
    return record.shimUrl
  }

  async function transformIfTypeScript(filename, source) {
    if (!isTypeScriptFile(filename)) return source
    const cached = cachedTransform(filename, source, 'esm')
    if (cached != null) return cached
    const { transformTypeScript } = await import('./node-typescript.js')
    return transformTypeScript(source, filename, 'esm')
  }

  /** 依存指定子をBlob URLへ解決する（ESMは再帰的にBlob化）。 */
  async function dependencyBlobUrl(spec, parentDir) {
    const resolved = resolveSpecifier(spec, parentDir)
    if (resolved.kind === 'builtin') {
      onBuiltinAccess?.(resolved.name)
      return interopBlobUrl(
        `builtin:${resolved.name}`, builtins[resolved.name])
    }
    const type = moduleTypeOf(resolved.filename)
    if (type === 'esm') return createEsmBlob(resolved.filename)
    if (type === 'json') {
      return interopBlobUrl(
        `json:${resolved.filename}`,
        JSON.parse(readText(resolved.filename)))
    }
    return interopBlobUrl(
      `cjs:${resolved.filename}`,
      moduleSystem.load(resolved.filename))
  }

  async function createEsmBlob(filename, sourceOverride) {
    let record = esmCache.get(filename)
    if (record?.blobUrl != null) return record.blobUrl
    if (record?.creating === true) {
      // 循環参照: シム経由で束縛だけ先に用意する
      return shimBlobUrl(record)
    }
    let source = sourceOverride ?? readText(filename)
    source = await transformIfTypeScript(filename, source)
    const ast = parseEsm(source, filename)
    record = {
      filename,
      exportNames: collectExportNames(ast, filename, new Set([filename])),
      blobUrl: null,
      shimUrl: null,
      creating: true,
      shimPopulated: false
    }
    esmCache.set(filename, record)
    try {
      const edits = []
      const parentDir = path.dirname(filename)
      for (const node of ast.body) {
        const sourceNode = node.source
        if (
          (node.type === 'ImportDeclaration' ||
            node.type === 'ExportNamedDeclaration' ||
            node.type === 'ExportAllDeclaration') &&
          sourceNode != null
        ) {
          edits.push({
            start: sourceNode.start,
            end: sourceNode.end,
            text: JSON.stringify(
              await dependencyBlobUrl(sourceNode.value, parentDir))
          })
        }
      }
      edits.push(...dynamicImportEdits(ast, source, filename))
      walkAst(ast, (node) => {
        if (node.type === 'MetaProperty') {
          edits.push({
            start: node.start,
            end: node.end,
            text: `globalThis.__avfsImportMeta(${JSON.stringify(filename)})`
          })
        }
      })
      const transformed = applyEdits(source.replace(/^#!.*\n/, '\n'), edits)
      record.blobUrl = moduleUrl(transformed)
      return record.blobUrl
    } finally {
      record.creating = false
    }
  }

  /** 循環用シムへ実モジュールの値を流し込む。 */
  async function populateShims() {
    for (const record of esmCache.values()) {
      if (record.shimUrl == null || record.blobUrl == null) continue
      if (record.shimPopulated) continue
      record.shimPopulated = true
      const ns = await import(/* @vite-ignore */ record.blobUrl)
      const shim = await import(/* @vite-ignore */ record.shimUrl)
      shim.__avfsSet(ns)
    }
  }

  async function loadEsm(filename, sourceOverride) {
    const url = await createEsmBlob(filename, sourceOverride)
    const ns = await import(/* @vite-ignore */ url)
    await populateShims()
    return ns
  }

  function namespaceOf(value) {
    const ns = { default: value }
    if (
      value != null &&
      (typeof value === 'object' || typeof value === 'function')
    ) {
      for (const key of Object.keys(value)) {
        if (!(key in ns)) ns[key] = value[key]
      }
    }
    return ns
  }

  /** 動的import()の実体（CJS/ESM双方の書き換え先）。 */
  async function dynamicImport(spec, parentFilename) {
    if (typeof spec !== 'string') {
      throw new TypeError('import() の引数は文字列でなければならない')
    }
    const resolved = resolveSpecifier(spec, path.dirname(parentFilename))
    if (resolved.kind === 'builtin') {
      onBuiltinAccess?.(resolved.name)
      return namespaceOf(builtins[resolved.name])
    }
    const type = moduleTypeOf(resolved.filename)
    if (type === 'esm') return loadEsm(resolved.filename)
    if (type === 'json') {
      return namespaceOf(JSON.parse(readText(resolved.filename)))
    }
    return namespaceOf(moduleSystem.load(resolved.filename))
  }

  function importMeta(filename) {
    return {
      url: `file://${filename}`,
      dirname: path.dirname(filename),
      filename,
      resolve: (spec) => {
        const resolved = resolveSpecifier(spec, path.dirname(filename))
        return resolved.kind === 'builtin'
          ? `node:${resolved.name.replace(/^node:/, '')}`
          : `file://${resolved.filename}`
      }
    }
  }

  return { loadEsm, dynamicImport, importMeta, moduleTypeOf, registry }
}
