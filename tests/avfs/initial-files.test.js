import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  INITIAL_FILES,
  initialFilesToDownload
} from '../../src/core/initial-files-core.js'

test('initial files: 追加ファイルはdebとdemos zip', () => {
  assert.deepEqual(
    INITIAL_FILES.map((file) => file.fileName),
    [
      'browser-ide-cli-tools_1.1+debian13_amd64.deb',
      'browser-ide-demos-1.0.0.zip'
    ]
  )
})

test('initial files: 完了後は取得せず、既存ファイルは除く', () => {
  assert.deepEqual(
    initialFilesToDownload({
      completed: true,
      existingFileNames: []
    }),
    []
  )
  assert.deepEqual(
    initialFilesToDownload({
      completed: false,
      existingFileNames: [INITIAL_FILES[0].fileName]
    }).map((file) => file.fileName),
    [INITIAL_FILES[1].fileName]
  )
  assert.deepEqual(
    initialFilesToDownload({
      completed: false,
      existingFileNames: INITIAL_FILES.map((file) => file.fileName)
    }),
    []
  )
})

test('initial files: public資産のサイズとSHA-256がpinと一致', async () => {
  for (const file of INITIAL_FILES) {
    const bytes = await readFile(
      new URL(`../../public/${file.assetPath}`, import.meta.url)
    )
    assert.equal(bytes.length, file.bytes, file.fileName)
    assert.equal(
      createHash('sha256').update(bytes).digest('hex'),
      file.sha256,
      file.fileName
    )
  }
})
