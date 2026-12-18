// rootfs overlay 下層の基本ファイル（第2段階）。
// apt/dpkg で導入した rootfs（/home/user/.local/rootfs）が上層、
// ここが下層。rootfs 側に実物があればそちらが優先される。
// terminfo は ncurses-base 由来（ncurses ライセンス）。nano/less の
// 依存には ncurses-base が含まれない（Debian では必須パッケージとして
// 常在が前提）ため、xterm 系2件だけを補う。従来は legacy ELF Worker が
// systemFiles へ配置していたもの。末尾が欠けたファイルだと infocmp は
// 読めても setupterm（nano/tput）が "Error opening terminal" で失敗する
// （実測。旧同梱分は xterm 3975B / xterm-256color 4050B で末尾欠落、
// 完全版は 3991B / 4071B）ため、必ず完全なファイルを置くこと。
const TERMINFO_XTERM =
  'GgE9ACYADwCdARAGeHRlcm18eHRlcm0tZGViaWFufHh0ZXJtIHRlcm1pbmFsIGVtdWxhdG9yIChYIFdpbmRvdyBTeXN0ZW0pAAABAAABAAAAAQAAAAABAQAAAAAAAAABAAABAAABAAAAAAAAAAABAFAACAAYAP//////////////////////////CABAAAAABAAGAAgAGQAeACYAKgAuAP//OQBKAEwAUABXAP//WQBmAP//agBuAHgAfAD/////gACEAIkAjgD//6AApQCqAP//rwC0ALkAvgDHAMsA0gD//+QA6QDvAPUA////////BwH///////8ZAf//HQH///////8fAf//JAH//////////ygBLAEyATYBOgE+AUQBSgFQAVYBXAFgAf//ZQH//2kBbgFzAXcBfgH//4UBiQGRAf////////////////////////////+ZAaIBqwH//64BtwHAAckB0gHbAeQB7QH2Af8B////////CAIMAhECFgIqAi0C/////z8CQgJNAlACUgJVArIC//+1Av//////////twK7Ar8CwwLHAv/////LAv//AAP/////BAMKA/////////////8QA/////////////8UAxgD//////////////////////////////////////////////////////////////////8cA/////8jA///////////KgMxAzgD/////z8D//9GA////////00D/////////////1QDWgNgA2cDbgN1A3wDhAOMA5QDnAOkA6wDtAO8A8MDygPRA9gD4APoA/AD+AMABAgEEAQYBB8EJgQtBDQEPAREBEwEVARcBGQEbAR0BHsEggSJBJAEmASgBKgEsAS4BMAEyATQBNcE3gTlBOoE///////////////////////////////////////////////////////////xBPwEAQUUBRgF//////////8hBWcF//////////////////+tBf///////////////////////7IF/////////////////////////////////////////////////////7gFyQX/////////////////////////////2wX////////fBekF///////////////////zBf///////////////////////////////////////////////////////////////////////////////////////////////////////////////woGDQYbW1oABwANABtbJWklcDElZDslcDIlZHIAG1szZwAbW0gbWzJKABtbSwAbW0oAG1slaSVwMSVkRwAbWyVpJXAxJWQ7JXAyJWRIAAoAG1tIABtbPzI1bAAIABtbPzEybBtbPzI1aAAbW0MAG1tBABtbPzEyOzI1aAAbW1AAG1tNABsoMAAbWzVtABtbMW0AG1s/MTA0OWgbWzIyOzA7MHQAG1sybQAbWzRoABtbOG0AG1s3bQAbWzdtABtbNG0AG1slcDElZFgAGyhCABsoQhtbbQAbWz8xMDQ5bBtbMjM7MDswdAAbWzRsABtbMjdtABtbMjRtABtbPzVoJDwxMDAvPhtbPzVsABtbIXAbWz8zOzRsG1s0bBs+ABtbTAB/ABtbM34AG09CABtPUAAbWzIxfgAbT1EAG09SABtPUwAbWzE1fgAbWzE3fgAbWzE4fgAbWzE5fgAbWzIwfgAbT0gAG1syfgAbT0QAG1s2fgAbWzV+ABtPQwAbWzE7MkIAG1sxOzJBABtPQQAbWz8xbBs+ABtbPzFoGz0AG1s/MTAzNGwAG1s/MTAzNGgAG0UAG1slcDElZFAAG1slcDElZE0AG1slcDElZEIAG1slcDElZEAAG1slcDElZFMAG1slcDElZEwAG1slcDElZEQAG1slcDElZEMAG1slcDElZFQAG1slcDElZEEAG1tpABtbNGkAG1s1aQAlcDElYxtbJXAyJXsxfSUtJWRiABtjABtbIXAbWz8zOzRsG1s0bBs+ABs4ABtbJWklcDElZGQAGzcACgAbTQAlPyVwOSV0GygwJWUbKEIlOxtbMCU/JXA2JXQ7MSU7JT8lcDUldDsyJTslPyVwMiV0OzQlOyU/JXAxJXAzJXwldDs3JTslPyVwNCV0OzUlOyU/JXA3JXQ7OCU7bQAbSAAJABtPdwAbT3kAG091ABtPcQAbT3MAYGBhYWZmZ2dpaWpqa2tsbG1tbm5vb3BwcXFycnNzdHR1dXZ2d3d4eHl5enp7e3x8fX1+fgAbW1oAG1s/N2gAG1s/N2wAG09FABtPRgAbT00AG1szOzJ+ABtbMTsyRgAbWzE7MkgAG1syOzJ+ABtbMTsyRAAbWzY7Mn4AG1s1OzJ+ABtbMTsyQwAbWzIzfgAbWzI0fgAbWzE7MlAAG1sxOzJRABtbMTsyUgAbWzE7MlMAG1sxNTsyfgAbWzE3OzJ+ABtbMTg7Mn4AG1sxOTsyfgAbWzIwOzJ+ABtbMjE7Mn4AG1syMzsyfgAbWzI0OzJ+ABtbMTs1UAAbWzE7NVEAG1sxOzVSABtbMTs1UwAbWzE1OzV+ABtbMTc7NX4AG1sxODs1fgAbWzE5OzV+ABtbMjA7NX4AG1syMTs1fgAbWzIzOzV+ABtbMjQ7NX4AG1sxOzZQABtbMTs2UQAbWzE7NlIAG1sxOzZTABtbMTU7Nn4AG1sxNzs2fgAbWzE4OzZ+ABtbMTk7Nn4AG1syMDs2fgAbWzIxOzZ+ABtbMjM7Nn4AG1syNDs2fgAbWzE7M1AAG1sxOzNRABtbMTszUgAbWzE7M1MAG1sxNTszfgAbWzE3OzN+ABtbMTg7M34AG1sxOTszfgAbWzIwOzN+ABtbMjE7M34AG1syMzszfgAbWzI0OzN+ABtbMTs0UAAbWzE7NFEAG1sxOzRSABtbMUsAG1s/NjlsABtbJWklZDslZFIAG1s2bgAbWz8lWzswMTIzNDU2Nzg5XWMAG1tjABtbMzk7NDltABtbMyU/JXAxJXsxfSU9JXQ0JWUlcDElezN9JT0ldDYlZSVwMSV7NH0lPSV0MSVlJXAxJXs2fSU9JXQzJWUlcDElZCU7bQAbWzQlPyVwMSV7MX0lPSV0NCVlJXAxJXszfSU9JXQ2JWUlcDElezR9JT0ldDElZSVwMSV7Nn0lPSV0MyVlJXAxJWQlO20AG1szbQAbWzIzbQAbWz82OWgbWyVpJXAxJWRzABtbPzY5aBtbJWk7JXAxJWRzABtbPAAbWzMlcDElZG0AG1s0JXAxJWRtABtbPzY5aBtbJWklcDElZDslcDIlZHMAG2wAG20AAwAAAFYArwBTBAEBAQAAAAkAEgAZACUAKgA8AEMASgBPAFUAXwB/AIUAjgCXAJ4ApQCsALMAugDBAMgAzwDWAN0A5ADrAPIA+QAAAQcBDgEVARwBIwEqATEBOAE/AUYBTQFUAVsBYgFpAXABdwF+AYUBjAGTAZoBoQGoAa8BtgG9AcQBywHSAdkB4AHnAe4B9QH8AQMCBwILAg8CEwIXAhsCHwIjAicCKwIvAjMCNwI7AkECWgJfAoQCAAADAAYACQAMAA8AEgAVABgAGwAeACEAJAAnACoALQAwADMANgA7AEAARQBKAE8AUwBYAF0AYgBnAGwAcgB4AH4AhACKAJAAlgCcAKIAqACtALIAtwC8AMEAxwDNANMA2QDfAOUA6wDxAPcA/QADAQkBDwEVARsBIQEnAS0BMwE5AT0BQgFHAUwBUQFWAVoBXgFiAWYBagFwAXYBfAGCAYgBjgGUAZkBnwGkAacBrAGvARtbPzIwMDRsABtbPzIwMDRoABtdMTEyBwAbXTEyOyVwMSVzBwAbWzNKABtdNTI7JXAxJXM7JXAyJXMHABtbMjAxfgAbWzIwMH4AG1s+YwAbWzIgcQAbWyVwMSVkIHEAG1s/MTAwNjsxMDAwJT8lcDElezF9JT0ldGglZWwlOwAbWz4wcQAbWz8xMDA0bAAbWz8xMDA0aAAbWzM7M34AG1szOzR+ABtbMzs1fgAbWzM7Nn4AG1szOzd+ABtbMTsyQgAbWzE7M0IAG1sxOzRCABtbMTs1QgAbWzE7NkIAG1sxOzdCABtbMTszRgAbWzE7NEYAG1sxOzVGABtbMTs2RgAbWzE7N0YAG1sxOzNIABtbMTs0SAAbWzE7NUgAG1sxOzZIABtbMTs3SAAbWzI7M34AG1syOzR+ABtbMjs1fgAbWzI7Nn4AG1syOzd+ABtbMTszRAAbWzE7NEQAG1sxOzVEABtbMTs2RAAbWzE7N0QAG1s2OzN+ABtbNjs0fgAbWzY7NX4AG1s2OzZ+ABtbNjs3fgAbWzU7M34AG1s1OzR+ABtbNTs1fgAbWzU7Nn4AG1s1Ozd+ABtbMTszQwAbWzE7NEMAG1sxOzVDABtbMTs2QwAbWzE7N0MAG1sxOzJBABtbMTszQQAbWzE7NEEAG1sxOzVBABtbMTs2QQAbWzE7N0EAG094ABtPdAAbT3YAG09yABtPRQAbT2sAG09sABtPbwAbT24AG09qABtPbQAbT3AAG1tJABtbTwAbWzI5bQAbXFs0MTtbMS02XVswLTldWzAtOV07MGMAG1s5bQAbWzwlaSVwMyVkOyVwMSVkOyVwMiVkOyU/JXA0JXRNJWVtJTsAG1A+XHxYVGVybVwoWzEtOV1bMC05XStcKRtcXABBWABYRgBYVABCRABCRQBDcgBDcwBFMwBNcwBQRQBQUwBSVgBTZQBTcwBYTQBYUgBmZABmZQBrREMzAGtEQzQAa0RDNQBrREM2AGtEQzcAa0ROAGtETjMAa0RONABrRE41AGtETjYAa0RONwBrRU5EMwBrRU5ENABrRU5ENQBrRU5ENgBrRU5ENwBrSE9NMwBrSE9NNABrSE9NNQBrSE9NNgBrSE9NNwBrSUMzAGtJQzQAa0lDNQBrSUM2AGtJQzcAa0xGVDMAa0xGVDQAa0xGVDUAa0xGVDYAa0xGVDcAa05YVDMAa05YVDQAa05YVDUAa05YVDYAa05YVDcAa1BSVjMAa1BSVjQAa1BSVjUAa1BSVjYAa1BSVjcAa1JJVDMAa1JJVDQAa1JJVDUAa1JJVDYAa1JJVDcAa1VQAGtVUDMAa1VQNABrVVA1AGtVUDYAa1VQNwBrYTIAa2IxAGtiMwBrYzIAa3A1AGtwQUREAGtwQ01BAGtwRElWAGtwRE9UAGtwTVVMAGtwU1VCAGtwWlJPAGt4SU4Aa3hPVVQAcm14eABydgBzbXh4AHhtAHhyAA=='
const TERMINFO_XTERM_256COLOR =
  'HgIlACYADwCdAVoGeHRlcm0tMjU2Y29sb3J8eHRlcm0gd2l0aCAyNTYgY29sb3JzAAABAAABAAAAAQAAAAABAQAAAAAAAAABAAABAAEBAAAAAAAAAAABAFAAAAAIAAAAGAAAAP////////////////////////////////////////////////////8AAQAAAAABAAAABAAGAAgAGQAeACYAKgAuAP//OQBKAEwAUABXAP//WQBmAP//agBuAHgAfAD/////gACEAIkAjgD//6AApQCqAP//rwC0ALkAvgDHAMsA0gD//+QA6QDvAPUA////////BwH///////8ZAf//HQH///////8fAf//JAH//////////ygBLAEyATYBOgE+AUQBSgFQAVYBXAFgAf//ZQH//2kBbgFzAXcBfgH//4UBiQGRAf////////////////////////////+ZAaIBqwH//64BtwHAAckB0gHbAeQB7QH2Af8B////////CAIMAhECFgIqAjMC/////0UCSAJTAlYCWAJbArgC//+7Av//////////vQLBAsUCyQLNAv/////RAv//BgP/////CgMQA/////////////8WA/////////////8aAx4D//////////////////////////////////////////////////////////////////8iA/////8pA///////////MAM3Az4D/////0UD//9MA////////1MD/////////////1oDYANmA20DdAN7A4IDigOSA5oDogOqA7IDugPCA8kD0APXA94D5gPuA/YD/gMGBA4EFgQeBCUELAQzBDoEQgRKBFIEWgRiBGoEcgR6BIEEiASPBJYEngSmBK4EtgS+BMYEzgTWBN0E5ATrBPAE///////////////////////////////////////////////////////////3BAIFBwUaBR4FJwUuBf////////////////////////////+MBf///////////////////////5EF/////////////////////////////////////////////////////5cFqAX/////////////////////////////ugX///////++Bf0F//////////////////89Bv///////////////////////////////////////////////////////////////////////////////////////////////////////////////1QGVwYbW1oABwANABtbJWklcDElZDslcDIlZHIAG1szZwAbW0gbWzJKABtbSwAbW0oAG1slaSVwMSVkRwAbWyVpJXAxJWQ7JXAyJWRIAAoAG1tIABtbPzI1bAAIABtbPzEybBtbPzI1aAAbW0MAG1tBABtbPzEyOzI1aAAbW1AAG1tNABsoMAAbWzVtABtbMW0AG1s/MTA0OWgbWzIyOzA7MHQAG1sybQAbWzRoABtbOG0AG1s3bQAbWzdtABtbNG0AG1slcDElZFgAGyhCABsoQhtbbQAbWz8xMDQ5bBtbMjM7MDswdAAbWzRsABtbMjdtABtbMjRtABtbPzVoJDwxMDAvPhtbPzVsABtbIXAbWz8zOzRsG1s0bBs+ABtbTAB/ABtbM34AG09CABtPUAAbWzIxfgAbT1EAG09SABtPUwAbWzE1fgAbWzE3fgAbWzE4fgAbWzE5fgAbWzIwfgAbT0gAG1syfgAbT0QAG1s2fgAbWzV+ABtPQwAbWzE7MkIAG1sxOzJBABtPQQAbWz8xbBs+ABtbPzFoGz0AG1s/MTAzNGwAG1s/MTAzNGgAG0UAG1slcDElZFAAG1slcDElZE0AG1slcDElZEIAG1slcDElZEAAG1slcDElZFMAG1slcDElZEwAG1slcDElZEQAG1slcDElZEMAG1slcDElZFQAG1slcDElZEEAG1tpABtbNGkAG1s1aQAlcDElYxtbJXAyJXsxfSUtJWRiABtjG10xMDQHABtbIXAbWz8zOzRsG1s0bBs+ABs4ABtbJWklcDElZGQAGzcACgAbTQAlPyVwOSV0GygwJWUbKEIlOxtbMCU/JXA2JXQ7MSU7JT8lcDUldDsyJTslPyVwMiV0OzQlOyU/JXAxJXAzJXwldDs3JTslPyVwNCV0OzUlOyU/JXA3JXQ7OCU7bQAbSAAJABtPdwAbT3kAG091ABtPcQAbT3MAYGBhYWZmZ2dpaWpqa2tsbG1tbm5vb3BwcXFycnNzdHR1dXZ2d3d4eHl5enp7e3x8fX1+fgAbW1oAG1s/N2gAG1s/N2wAG09FABtPRgAbT00AG1szOzJ+ABtbMTsyRgAbWzE7MkgAG1sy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dE0lZW0lOwAbUD5cfFhUZXJtXChbMS05XVswLTldK1wpG1xcAEFYAFhGAFhUAEJEAEJFAENyAENzAEUzAE1zAFBFAFBTAFJWAFNlAFNzAFhNAFhSAGZkAGZlAGtEQzMAa0RDNABrREM1AGtEQzYAa0RDNwBrRE4Aa0ROMwBrRE40AGtETjUAa0RONgBrRE43AGtFTkQzAGtFTkQ0AGtFTkQ1AGtFTkQ2AGtFTkQ3AGtIT00zAGtIT000AGtIT001AGtIT002AGtIT003AGtJQzMAa0lDNABrSUM1AGtJQzYAa0lDNwBrTEZUMwBrTEZUNABrTEZUNQBrTEZUNgBrTEZUNwBrTlhUMwBrTlhUNABrTlhUNQBrTlhUNgBrTlhUNwBrUFJWMwBrUFJWNABrUFJWNQBrUFJWNgBrUFJWNwBrUklUMwBrUklUNABrUklUNQBrUklUNgBrUklUNwBrVVAAa1VQMwBrVVA0AGtVUDUAa1VQNgBrVVA3AGthMgBrYjEAa2IzAGtjMgBrcDUAa3BBREQAa3BDTUEAa3BESVYAa3BET1QAa3BNVUwAa3BTVUIAa3BaUk8Aa3hJTgBreE9VVABybXh4AHJ2AHNteHgAeG0AeHIA'

function base64ToBytes(encoded) {
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

// 組み込みコマンド（シェル組み込み・内蔵実行系）のプレースホルダ。
// 実体はホスト側にあり、ELF ゲストからの exec は委譲 spawn が
// basename で解決する（manager.js）。ただし GNU make のように
// exec 前にゲスト FS で /bin/sh や PATH 候補（/usr/bin/cc 等）の
// 存在を stat するプログラムは、実ファイルが無いと exec へ進まず
// ENOENT になるため、shebang だけの実行可能ファイルを置く。
// apt/dpkg で実物を入れれば上層が優先される。
const PLACEHOLDER = { data: '#!/bin/sh\n', mode: 0o755 }
const USR_BIN_PLACEHOLDERS = [
  'sh', 'bash', 'cc', 'c++', 'gcc', 'g++', 'clang', 'clang++',
  'wasm-ld', 'echo', 'printf', 'cat', 'cp', 'mv', 'rm', 'mkdir',
  'touch', 'ln', 'chmod', 'ls', 'grep', 'head', 'tail', 'wc', 'pwd',
  'true', 'false', 'test', 'env', 'date', 'dirname', 'basename',
  'which', 'python', 'python3', 'pip', 'pip3', 'node', 'npm',
  'java', 'javac', 'apt', 'apt-get', 'dpkg', 'man', 'elf', 'git'
]

/**
 * トップレベル名 -> staticTree 形式の下層エントリ
 * （キーはマウント相対パス）。デーモン Worker が /usr /etc 等へ
 * overlay マウントする際に使う。
 */
export const ROOTFS_BASICS = {
  etc: {
    '/passwd': {
      data: 'root:x:0:0:root:/root:/bin/sh\n' +
        'user:x:1000:1000:user:/home/user:/bin/sh\n'
    },
    '/group': { data: 'root:x:0:\nuser:x:1000:\n' },
    // 通常 libpaper の maintainer script が作るが、dpkg 展開では
    // 実行されないため補う（ghostscript 等が参照する）
    '/papersize': { data: 'a4\n' }
  },
  bin: {
    '/sh': PLACEHOLDER,
    '/bash': PLACEHOLDER
  },
  usr: {
    ...Object.fromEntries(
      USR_BIN_PLACEHOLDERS.map((name) => [`/bin/${name}`, PLACEHOLDER])
    ),
    '/share/terminfo/x/xterm': { data: base64ToBytes(TERMINFO_XTERM) },
    '/share/terminfo/x/xterm-256color': {
      data: base64ToBytes(TERMINFO_XTERM_256COLOR)
    }
  },
  root: {
    // ゲスト uid は 0。nano の履歴等が書けるよう用意する
    '/.local/share/nano/.keep': { data: '' }
  },
  var: {
    '/tmp/.keep': { data: '' }
  }
}
