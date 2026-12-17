// tkinter / PySide6 シムの単体検証（example 検証で見つけた不足分）。
// 表示チャネルは使わず、ローカル python3 でシムを直接 import する。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as path from 'node:path'

const shimDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../src/avfs/display/python-shim')

test('tkinter/PySide6 シム example 互換API', () => {
  const code = `
import tkinter as tk
root = tk.Tk()
# grid の columnconfigure/rowconfigure、winfo_children、grid_configure
root.columnconfigure(0, weight=1)
root.rowconfigure(0, weight=1)
frame = tk.Frame(root)
frame.grid(column=0, row=0)
entry = tk.Entry(frame, width=7)
entry.grid(column=1, row=0)
for child in frame.winfo_children():
    child.grid_configure(padx=5, pady=5)
assert entry.req_size()[0] == 7 * 12 + 8
# master 省略はデフォルトルートに付く
label = tk.Label(text='x')
assert label.master is root
# option_add / option_get
root.option_add('*font', ('X', 14))
assert root.option_get('*font') == ('X', 14)
# Radiobutton は variable == value のものだけ選択
var = tk.IntVar(); var.set(1)
r1 = tk.Radiobutton(root, text='A', variable=var, value=1)
r2 = tk.Radiobutton(root, text='B', variable=var, value=2)
assert r1._is_checked() and not r2._is_checked()
r2.invoke()
assert var.get() == 2 and r2._is_checked() and not r1._is_checked()
# Checkbutton onvalue/offvalue
cvar = tk.StringVar(); cvar.set('off')
check = tk.Checkbutton(root, text='c', variable=cvar,
                       onvalue='on', offvalue='off')
check.invoke(); assert cvar.get() == 'on'
# StringVar.set は再描画を促し、Entry textvariable に反映される
display = tk.StringVar()
calc_entry = tk.Entry(root, textvariable=display)
root._dirty = False
display.set('12')
assert calc_entry.get() == '12' and root._dirty
# Frame.propagate: False で width/height を保ち、True で子駆動へ戻る
proot = tk.Tk(); proot.geometry('500x400')
pframe = tk.Frame(proot, width=120, height=60); pframe.pack()
tk.Label(pframe, text='x' * 40).pack()
assert pframe.req_size()[0] > 120  # propagate 有効: 子駆動
pframe.propagate(False); proot._relayout()
assert pframe.req_size() == (120, 60)
assert (pframe.winfo_width(), pframe.winfo_height()) == (120, 60)
assert pframe.propagate() is False
assert pframe.pack_propagate() is False
assert pframe.grid_propagate() is False
pframe.propagate(True); proot._relayout()
assert pframe.req_size()[0] > 120 and pframe.propagate() is True
# grid の子は pack_propagate ではなく grid_propagate に従う
gframe = tk.Frame(proot, width=100, height=50); gframe.grid(row=0, column=0)
tk.Label(gframe, text='y' * 40).grid(row=0, column=0)
gframe.pack_propagate(False); proot._relayout()
assert gframe.req_size()[0] > 100
gframe.grid_propagate(False); proot._relayout()
assert gframe.req_size() == (100, 50)
assert (gframe.winfo_width(), gframe.winfo_height()) == (100, 50)
gframe.grid_propagate(True); proot._relayout()
assert gframe.req_size()[0] > 100

from PySide6.QtCore import QTime, QDate, Qt
assert QTime(13, 5, 9).toString('hh:mm:ss AP') == '01:05:09 PM'
assert QTime(0, 0, 0).secsTo(QTime(1, 0, 0)) == 3600
assert QDate(2026, 12, 17).toString('yyyy/MM/dd') == '2026/12/17'
assert Qt.Orientation.Horizontal == 1
assert Qt.AlignmentFlag.AlignCenter == 0x84

from PySide6.QtWidgets import (QApplication, QWidget, QGridLayout,
    QLabel, QTableWidget, QTableWidgetItem, QLCDNumber)
app = QApplication([])
import builtins
assert builtins.qApp is app
w = QWidget()
grid = QGridLayout(w)
a, b = QLabel('a'), QLabel('b')
grid.addWidget(a, 0, 0)
grid.addWidget(b, 0, 1)
w.resize(400, 200)
w._apply_layout()
assert b.x() > a.x()
table = QTableWidget(2, 2)
table.setItem(1, 1, QTableWidgetItem('Cell'))
assert table.item(1, 1).text() == 'Cell' and table.rowCount() == 2
lcd = QLCDNumber(2)
lcd.display(42)
assert lcd.intValue() == 42
print('ALL OK')
`
  const out = execFileSync('python3', ['-c', code], {
    env: { ...process.env, PYTHONPATH: shimDir, PYTHONDONTWRITEBYTECODE: '1' },
    encoding: 'utf8',
  })
  assert.match(out, /ALL OK/)
})
