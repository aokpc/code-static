import { initVfs } from './vfs'

export {
  BASHRC_PATH,
  BASH_HISTORY_PATH,
  HOME_DIR,
  REAL_WORKSPACE_DIR,
  WORKSPACE_DIR,
  WORKSPACE_FILE,
  shellFileSystem
} from './vfs'

const SAMPLE_FILES: Record<string, string> = {
  'README.md': `# サンプルワークスペース

ブラウザ上のみで動くVSCode風IDEです。サーバには何も送信されません
（gitのclone/push時の公共CORSプロキシ経由を除く）。

## 使い方

- 左のエクスプローラから \`main.c\` / \`main.py\` を編集できます。
  C/C++とPythonは診断・補完・hover・定義ジャンプが効きます（下記LSP参照）
- HTML/CSS/JavaScript/TypeScriptも補完・hover・診断・定義ジャンプが効きます。
  \`site/\` のサンプルはコマンドパレット
  「Browser IDE: フォルダをプレビュー配信」で \`site\` を選ぶと
  エディタ横にプレビュー表示され、保存でライブリロードされます
- 下のターミナル（Ctrl+\` で表示切替）で \`help\` と打つとコマンド一覧が出ます
- C: \`clang main.c -o a.out && ./a.out\`（clang++も可、scanfの対話入力可）
- Python: \`python main.py\` / \`python\` でREPL / \`python -m pip install <pkg>\`
- git: \`git init && git add . && git commit -m init\`。SCMビュー（左の枝アイコン）
  でもステージ・コミット・diff確認ができます。clone/pushは公共CORSプロキシ経由
- フォルダを開く: Ctrl+K Ctrl+O（またはコマンドパレット
  「Browser IDE: フォルダを開く」）でChromeの実フォルダを
  \`/mnt/<名前>\` にマウントして直接編集できます。再訪時は通知から復元できます
- \`/home/user/workspace\`（\`~/workspace\`、\`/workspace\` はそこへのリンク）は
  IndexedDBに永続化されます（リロードしても残ります）。
  \`~/.bashrc\`（alias・export定義、gcc/g++はclangへのalias）と
  \`~/.bash_history\` も使えます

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
`,
  'site/index.html': `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>browser-ide preview sample</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <main>
    <h1 id="title">Hello, preview!</h1>
    <p>このページはService Worker経由でワークスペースから配信されています。</p>
    <button id="counter" type="button">count: 0</button>
  </main>
  <script src="app.js"></script>
</body>
</html>
`,
  'site/style.css': `body {
  font-family: system-ui, sans-serif;
  margin: 2rem;
  color: #1e1e1e;
  background: #f5f5f5;
}

main {
  max-width: 36rem;
  margin: 0 auto;
  padding: 1.5rem;
  background: #fff;
  border-radius: 0.75rem;
  box-shadow: 0 2px 12px rgb(0 0 0 / 12%);
}

button {
  font-size: 1rem;
  padding: 0.5rem 1rem;
  cursor: pointer;
}
`,
  'site/app.js': `let count = 0
const button = document.getElementById('counter')
button.addEventListener('click', () => {
  count += 1
  button.textContent = \`count: \${count}\`
})
`
}

/** ZenFSを初期化し、オーバーレイFSプロバイダを登録する。workbench初期化前に呼ぶ。 */
export async function initWorkspace(): Promise<void> {
  await initVfs(SAMPLE_FILES)
}
