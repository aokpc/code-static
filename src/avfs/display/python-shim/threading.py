"""threading シム（Pyodide 協調実行）。本体は _avfs_threading.py。

Worker が表示チャネルの有無によらず設置し、実行ごとに
sys.modules['threading'] をこのシムへ差し替える。
方式と制限は _avfs_threading.py 冒頭と docs/python-adapter.md 参照。
"""
from _avfs_threading import *  # noqa: F401,F403
from _avfs_threading import (  # noqa: F401
    _active,
    _avfs_abort_all,
    _avfs_gui_yield,
    _avfs_join_non_daemon,
    _dangling,
    _register_atexit,
)
