import {
  RegisteredFileSystemProvider,
  RegisteredMemoryFile,
  registerFileSystemOverlay
} from '@codingame/monaco-vscode-files-service-override'
import * as vscode from 'vscode'
import type { ShellFileSystem } from './shell'

export const WORKSPACE_DIR = '/workspace'
export const WORKSPACE_FILE = vscode.Uri.file('/workspace.code-workspace')

const SAMPLE_FILES: Record<string, string> = {
  'README.md': `# サンプルワークスペース

ブラウザIDE（VSCode workbench + 仮想シェル）のPhase 1基盤です。

- 左のエクスプローラから \`main.c\` / \`main.py\` を編集できます
- 下のターミナルで \`help\` と打つと最小シェルのコマンド一覧が出ます
- ファイルはまだメモリ上のみ（リロードで初期化）。永続化はZenFS導入フェーズで対応
`,
  'main.c': `#include <stdio.h>

int fib(int n) {
    return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

int main(void) {
    printf("fib(10) = %d\\n", fib(10));
    return 0;
}
`,
  'main.py': `def fib(n: int) -> int:
    return n if n < 2 else fib(n - 1) + fib(n - 2)


if __name__ == "__main__":
    print(f"fib(10) = {fib(10)}")
`
}

/**
 * オーバーレイFSにサンプルワークスペースを登録する。
 * 将来 ZenFS（OPFS / File System Access）へ差し替える接続点。
 */
export function registerSampleWorkspace(): void {
  const provider = new RegisteredFileSystemProvider(false)
  for (const [name, content] of Object.entries(SAMPLE_FILES)) {
    provider.registerFile(
      new RegisteredMemoryFile(vscode.Uri.file(`${WORKSPACE_DIR}/${name}`), content)
    )
  }
  provider.registerFile(
    new RegisteredMemoryFile(
      WORKSPACE_FILE,
      JSON.stringify({ folders: [{ path: WORKSPACE_DIR }] }, null, 2)
    )
  )
  registerFileSystemOverlay(1, provider)
}

/** シェル用FSアダプタ。エディタでの編集内容も反映される。 */
export const shellFileSystem: ShellFileSystem = {
  async list(dir) {
    const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(dir))
    return entries.map(([name, type]) => ({
      name,
      directory: type === vscode.FileType.Directory
    }))
  },
  async read(path) {
    const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(path))
    return new TextDecoder().decode(bytes)
  }
}
