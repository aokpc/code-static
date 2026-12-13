import { initVfs } from './vfs'

export { WORKSPACE_DIR, WORKSPACE_FILE, shellFileSystem } from './vfs'

const SAMPLE_FILES: Record<string, string> = {
  'README.md': `# サンプルワークスペース

ブラウザIDE（VSCode workbench + 仮想シェル）です。

- 左のエクスプローラから \`main.c\` / \`main.py\` を編集できます
- 下のターミナルで \`help\` と打つとシェルのコマンド一覧が出ます
- C: \`clang main.c -o a.out && ./a.out\`（初回のみclangをダウンロード）
- Python: \`python main.py\` / \`python\` でREPL（初回のみPyodideをダウンロード）
- \`/workspace\` はIndexedDBに永続化されます（リロードしても残ります）
- コマンドパレットの「Browser IDE: フォルダを開く」でChromeの実フォルダを
  \`/mnt/<名前>\` にマウントして直接編集できます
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

/** ZenFSを初期化し、オーバーレイFSプロバイダを登録する。workbench初期化前に呼ぶ。 */
export async function initWorkspace(): Promise<void> {
  await initVfs(SAMPLE_FILES)
}
