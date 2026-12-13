import { initVfs } from './vfs'

export { WORKSPACE_DIR, WORKSPACE_FILE, shellFileSystem } from './vfs'

const SAMPLE_FILES: Record<string, string> = {
  'README.md': `# サンプルワークスペース

ブラウザ上のみで動くVSCode風IDEです。サーバには何も送信されません
（gitのclone/push時の公共CORSプロキシ経由を除く）。

## 使い方

- 左のエクスプローラから \`main.c\` / \`main.py\` を編集できます。
  C/C++とPythonは診断・補完・hover・定義ジャンプが効きます（下記LSP参照）
- 下のターミナル（Ctrl+\` で表示切替）で \`help\` と打つとコマンド一覧が出ます
- C: \`clang main.c -o a.out && ./a.out\`（clang++も可、scanfの対話入力可）
- Python: \`python main.py\` / \`python\` でREPL / \`python -m pip install <pkg>\`
- git: \`git init && git add . && git commit -m init\`。SCMビュー（左の枝アイコン）
  でもステージ・コミット・diff確認ができます。clone/pushは公共CORSプロキシ経由
- フォルダを開く: Ctrl+K Ctrl+O（またはコマンドパレット
  「Browser IDE: フォルダを開く」）でChromeの実フォルダを
  \`/mnt/<名前>\` にマウントして直接編集できます。再訪時は通知から復元できます
- \`/workspace\` はIndexedDBに永続化されます（リロードしても残ります）

## 初回ダウンロードについて

ツールチェーンは使うときにCDNから遅延ダウンロードされ、以後は
Service Workerキャッシュでオフラインでも使えます（目安）:

- clang: 約23MB / Pyodide: 約7MB〜
- clangd（C/C++補完・診断）: 約21MB / Pyright（Python補完・診断）: 約3MB

## キーバインド

- Ctrl+\` ターミナル表示切替 / Ctrl+Alt+T 新しいシェル
- Ctrl+K Ctrl+O フォルダを開く / Ctrl+K Ctrl+Shift+O 前回のフォルダを再度開く
- Ctrl+Alt+C clangd再起動 / Ctrl+Alt+P Pyright再起動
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
