// Arduino example一覧とコピー。
//
// 公式exampleはarduino/arduino-examples（LGPL-2.1+）、同梱ライブラリの
// exampleはArduinoCore-avr（LGPL-2.1+）/ arduino-libraries（各ライセンス、
// Servo・LiquidCrystalはLGPL-2.1+）から、jsDelivr CDN経由で遅延取得する
// （Access-Control-Allow-Origin: * / CORP: cross-originを確認済み）。
// 取得したスケッチはワークスペースへコピーして開く。example本文の
// ライセンス表記は各ファイル冒頭に含まれるため、そのまま保持する。
// インストール済みユーザーライブラリのexamplesフォルダも走査する。
import { t, type PlainMessageKey } from '../i18n'
import {
  ARDUINO_LIBRARIES_DIR,
  installedLibraries
} from './arduino-libs'
import { writeBytes, zenfsPromises } from '../core/vfs'
import { ensureEmptyDiagram } from './diagram-seed'
import { fetchWithTimeout } from '../core/net'
import { ARDUINO_EXAMPLE_CATALOG } from './arduino-examples-core.js'

export interface ArduinoExample {
  /** 表示名（スケッチ名） */
  name: string
  /** 出所分類（公式 / ライブラリ名） */
  source: string
  /** 分類内のカテゴリ（公式の01.Basics等） */
  category?: string
  description?: string
  /** 取得URL（リモートexample） */
  url?: string
  /** ローカルパス（ユーザーライブラリexampleのフォルダ） */
  localDir?: string
  /** コンパイルに必要な未同梱ライブラリ名（インストール導線用） */
  requiresLibrary?: string
}

/**
 * 公式＋同梱ライブラリのexampleカタログ（ATmega328Pで使える代表例）。
 * 一覧自体は arduino-examples-core.js の単一定義で、ここでは
 * 出所・説明文のi18n解決だけを行う。
 */
export const ARDUINO_EXAMPLES: ArduinoExample[] = ARDUINO_EXAMPLE_CATALOG.map(
  (entry) => ({
    name: entry.name,
    source:
      entry.library == null
        ? t('arduino.example.official')
        : t('arduino.example.librarySource', { library: entry.library }),
    category: entry.category,
    description: t(entry.descriptionKey as PlainMessageKey),
    url: entry.url,
    requiresLibrary: entry.requiresLibrary
  })
)

/** インストール済みユーザーライブラリのexamplesフォルダを走査する。 */
export async function userLibraryExamples(): Promise<ArduinoExample[]> {
  const out: ArduinoExample[] = []
  let libs
  try {
    libs = await installedLibraries()
  } catch {
    return out
  }
  for (const lib of libs) {
    const examplesDir = `${ARDUINO_LIBRARIES_DIR}/${lib.dir}/examples`
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 3 || out.length >= 200) return
      let entries
      try {
        entries = await zenfsPromises.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      const inoFiles = (
        entries as { name: string; isDirectory(): boolean }[]
      ).filter((e) => !e.isDirectory() && /\.ino$/i.test(e.name))
      if (inoFiles.length > 0) {
        // スケッチフォルダ単位で1件（フォルダ名＝スケッチ名が通常）
        const name = dir.split('/').pop() ?? inoFiles[0].name
        out.push({
          name,
          source: t('arduino.example.librarySource', { library: lib.name }),
          description: t('arduino.example.userDesc', {
            name: lib.name,
            version: lib.version
          }),
          localDir: dir
        })
        return
      }
      for (const entry of entries as {
        name: string
        isDirectory(): boolean
      }[]) {
        if (entry.isDirectory()) await walk(`${dir}/${entry.name}`, depth + 1)
      }
    }
    await walk(examplesDir, 0)
  }
  return out
}

async function pathExists(path: string): Promise<boolean> {
  return zenfsPromises
    .stat(path)
    .then(() => true)
    .catch(() => false)
}

/**
 * exampleをワークスペースへコピーし、開くべき.inoパスを返す。
 * 同名フォルダがある場合は連番（Name2, Name3…）を付ける。
 */
export async function copyExampleToWorkspace(
  example: ArduinoExample
): Promise<string> {
  const baseName = example.name.replace(/[\\/:*?"<>|]/g, '_')
  let dir = `/workspace/${baseName}`
  for (let i = 2; await pathExists(dir); i++) {
    dir = `/workspace/${baseName}${i}`
  }
  const folderName = dir.split('/').pop() as string
  await zenfsPromises.mkdir(dir, { recursive: true })
  if (example.localDir != null) {
    // フォルダ内の全ファイルをコピー（.inoはフォルダ名に合わせて改名）
    const entries = await zenfsPromises.readdir(example.localDir, {
      withFileTypes: true
    })
    let mainIno: string | null = null
    for (const entry of entries as {
      name: string
      isDirectory(): boolean
    }[]) {
      if (entry.isDirectory()) continue
      const data = await zenfsPromises.readFile(
        `${example.localDir}/${entry.name}`
      )
      const destName = /\.ino$/i.test(entry.name)
        ? `${folderName}.ino`
        : entry.name
      await writeBytes(`${dir}/${destName}`, new Uint8Array(data as any))
      if (/\.ino$/i.test(entry.name)) mainIno = `${dir}/${destName}`
    }
    if (mainIno == null) throw new Error(t('arduino.example.noIno'))
    await ensureEmptyDiagram(dir)
    return mainIno
  }
  if (example.url == null) throw new Error(t('arduino.example.noSource'))
  const res = await fetchWithTimeout(example.url)
  if (!res.ok) {
    throw new Error(
      t('arduino.example.fetchFailed', { status: res.status, url: example.url })
    )
  }
  const text = await res.text()
  const path = `${dir}/${folderName}.ino`
  await writeBytes(path, new TextEncoder().encode(text))
  await ensureEmptyDiagram(dir)
  return path
}
