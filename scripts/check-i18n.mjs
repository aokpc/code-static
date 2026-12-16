// メッセージカタログ検査: ja/enのキー一致（型でも検査される）、
// {placeholder} の一致、未使用キーを報告する。
// 使い方: node scripts/check-i18n.mjs（npm run check-i18n）
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ja } from '../src/i18n/messages.ja.ts'
import { en } from '../src/i18n/messages.en.ts'

const placeholders = (text) =>
  [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',')

let failed = false
for (const key of Object.keys(ja)) {
  if (!(key in en)) {
    console.error(`enにキーがありません: ${key}`)
    failed = true
  } else if (placeholders(ja[key]) !== placeholders(en[key])) {
    console.error(
      `placeholder不一致: ${key} ja={${placeholders(ja[key])}} en={${placeholders(en[key])}}`
    )
    failed = true
  }
}
for (const key of Object.keys(en)) {
  if (!(key in ja)) {
    console.error(`jaにキーがありません: ${key}`)
    failed = true
  }
}

// 未使用キー（警告のみ。動的キー参照の誤検出を避けるため文字列一致で見る）
const sources = []
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path)
    // avfs の素JS Worker も t() を使うため .js も対象にする
    else if ((path.endsWith('.ts') || path.endsWith('.js')) &&
        !path.includes('/i18n/')) {
      sources.push(readFileSync(path, 'utf8'))
    }
  }
}
walk(new URL('../src', import.meta.url).pathname)
const allSource = sources.join('\n')
const unused = Object.keys(ja).filter((key) => !allSource.includes(`'${key}'`))
if (unused.length > 0) {
  console.warn(`未使用キー ${unused.length}件: ${unused.join(', ')}`)
}
console.log(
  `i18n catalog: ${Object.keys(ja).length} keys (ja/en), unused ${unused.length}`
)
process.exit(failed ? 1 : 0)
