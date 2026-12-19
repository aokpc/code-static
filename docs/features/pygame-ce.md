# pygame-ce

Pyodide 公式パッケージの pygame-ce 2.5.7（SDL 2.32.10）がそのまま動く。
表示・イベント・キー・マウスだけを表示タブへ配線するラッパを被せており、
描画・sprite・font・transform・time は実 pygame-ce のまま。

## 使い方

設定もインストールも不要。普通の pygame コードを実行する。

```python
import pygame

pygame.init()
screen = pygame.display.set_mode((640, 400))
pygame.display.set_caption("pygame-ce")
clock = pygame.time.Clock()
x = 0
running = True
while running:
    for event in pygame.event.get():
        if event.type == pygame.QUIT:
            running = False
    screen.fill((16, 16, 32))
    pygame.draw.circle(screen, (255, 200, 80), (x % 640, 200), 24)
    pygame.display.flip()
    x += 2
    clock.tick(60)
pygame.quit()
```

```sh
python game.py
```

- ウィンドウは表示タブへ出る。表示タブをクリックしてフォーカスすると
  キー・マウス入力がゲームへ届く。ウィンドウを閉じると
  `pygame.QUIT` イベントが来る。
- wheel（約 1.5MB）は CDN から取得する。コードが pygame に触れる
  場合（`-c` のコード、スクリプト本文、モジュール名、ノートブック
  セル）に worker が `loadPackage('pygame-ce')` で先行取得する。
  取得に失敗した場合は警告のみで実行を続ける（その場合
  `import pygame` は失敗する）。
- 表示チャネルが無い実行（表示設定無効・SAB 不可・アタッチ失敗）でも
  ラッパは設置され、`pygame.init()` は display を失敗として数えて
  `(1, 3)` を返す。`display.set_mode()` は `pygame.error` になる
  （実 SDL 初期化の fatal error 回避）。Surface のみの利用は可能。

## code-static での実装方法

- 本体の資産同梱は無い。Pyodide 公式パッケージ pygame-ce 2.5.7 を
  CDN から取得する（wheel 約 1.5MB）。ただし Pyodide 公式 wheel には
  型スタブ（.pyi）が含まれないため、同版 2.5.7 公式 wheel 収録の
  公式 .pyi を avfs-files zip 内
  （`python-shim/pygame-stubs/pygame/`）へ同梱し、Pyright の
  extraPaths へ入れて補完・ホバー・診断に使う。
- SDL のビデオ初期化は Worker 内で fatal error になるため、
  `src/avfs/display/python-shim/pygame.py` のラッパが表示チャネルの
  有無によらず `import pygame` を受け、実 pygame-ce を読み込んで
  display / event / key / mouse の入出力面だけを差し替える:
  - `display.set_mode` は実 Surface ＋表示タブ側の Wayland ウィンドウを
    作る。
  - `display.flip` / `update` は Surface の BGRA を表示タブへ commit
    し、ついでに入力を取り込む。
  - `event.get` / `poll` / `wait` は表示ブリッジの入力を pygame の
    `Event` へ変換して返す。キー・マウスの状態取得もブリッジ経由。
- 差し替え面以外（描画、sprite、font、transform、time 等）は実物の
  ため、自前実装に対する import 警告・未実装警告の対象には含めない。

## 制限

- mixer 音声は未対応。そのため `pygame.init()` は `(2, 2)`
  （成功 2・失敗 2）を返す。音声前提のコードは分岐が必要。
- `Surface.convert()` / `convert_alpha()` はエラーになる。
  代替は `copy()`。
- OpenGL（`pygame.OPENGL`）、fullscreen、grab（マウス固定）、
  IME は未対応。
- 日本語フォントは同梱しない。日本語テキストを描く場合は
  フォントファイルをワークスペースへ置いて `pygame.font.Font` で
  明示的に読む必要がある（既定フォントでは日本語は出ない）。
- 検証は単体テスト（偽の実 pygame-ce＋ブリッジで差し替え面と入力変換）
  とヘッドレス Chrome（ローカル dist、実 CDN）での set_mode・draw・
  sprite・font・flip、実クリックとキー入力、close からの QUIT 終了まで。
  Safari 実機は未検証。
