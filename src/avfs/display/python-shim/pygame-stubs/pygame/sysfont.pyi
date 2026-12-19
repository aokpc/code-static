# pygame-ce 2.5.7 公式wheelに.pyiが無いため最小限を補ったもの
from typing import Any

Sysfonts: dict[str, Any]
Sysalias: dict[str, Any]
is_init: bool

def initsysfonts() -> None: ...
def create_aliases() -> None: ...
def get_fonts() -> list[str]: ...
def match_font(
    name: str,
    bold: bool = ...,
    italic: bool = ...,
) -> str | None: ...
def SysFont(
    name: str | None,
    size: int,
    bold: bool = ...,
    italic: bool = ...,
    constructor: Any = ...,
) -> Any: ...
