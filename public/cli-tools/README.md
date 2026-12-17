# browser-ide-cli-tools

nano / find / tar / zip / unzip / vi / vim を、依存ライブラリごと
単一 .deb に統合したもの。初期 FS には実体を置かず、対象コマンドの
初回実行時に IDE が遅延取得し（SHA-256 照合付き）、永続 rootfs
（`~/.local/rootfs`）へ展開する。2 回目以降は展開済み実体を使う。

- 生成: リポジトリの `scripts/build-cli-tools-deb.py`
  （Debian 13 stable amd64 の Packages 索引から依存閉包を解決し、
  各 .deb の SHA-256 を索引と照合してマージ）
- 収録: nano 8.4、findutils 4.10.0、tar 1.35、zip 3.0、unzip 6.0、
  vim-tiny 9.1.1230 + vim-common、libncursesw6、libtinfo6、
  libpcre2-8-0、libselinux1、libacl1、libbz2-1.0
- 除外: libc6 / libgcc-s1（同梱 glibc・libgcc 資産で満たされる）、
  gcc-14-base（ドキュメントのみ）、locale / man / info 等
- ライセンス: 各パッケージの copyright を
  `usr/share/doc/<パッケージ>/copyright` に保持している
- 圧縮は gzip（xz は IDE 側で追加 CDN 取得が要るため）
