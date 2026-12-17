// C guest スタブ（wayland-client / termios）の型付き wrapper 回帰テスト。
// 典型的な Wayland クライアント例（Weston simple-shm 等）が使う
// wl_surface_damage_buffer / xdg_toplevel_set_maximized / wl_region /
// wl_seat_get_touch / 各 release と、termios の cfsetspeed が
// 宣言・定義とも存在し、interface 表の method/event 数が
// protocol.js（compositor 側）と一致することを実コンパイルで検証する。
// ホスト clang + wasip1 sysroot が無い環境では skip（wasi-net と同じ前提）。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync
} from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createWasiImports, WasiExit } from '../../src/avfs/runtimes/wasi.js'
import { INTERFACES } from '../../src/avfs/display/protocol.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const sysroot = join(root, '../async-vfs-runtime/forks/clang/probe/sysroot')
const scratch = join(root, '.scratch/c-guest-wrappers')
mkdirSync(join(scratch, 'tmp'), { recursive: true })

const SRC = String.raw`
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <termios.h>
#include <wayland-client.h>

static void touch_down(void *d, struct wl_touch *t, uint32_t s, uint32_t time,
                       struct wl_surface *sf, int32_t id, wl_fixed_t x,
                       wl_fixed_t y) {
  (void)d; (void)t; (void)s; (void)time; (void)sf; (void)id; (void)x; (void)y;
}
static const struct wl_touch_listener touch_listener = { touch_down };

int main(void) {
  struct termios tio;
  memset(&tio, 0, sizeof(tio));
  if (cfsetspeed(&tio, 9600) != 0) return 1;
  printf("speeds=%u,%u\n", cfgetispeed(&tio), cfgetospeed(&tio));
  printf("methods kb=%d touch=%d output=%d buffer=%d surface=%d "
         "toplevel=%d seat=%d\n",
         wl_keyboard_interface.method_count,
         wl_touch_interface.method_count,
         wl_output_interface.method_count,
         wl_buffer_interface.method_count,
         wl_surface_interface.method_count,
         xdg_toplevel_interface.method_count,
         wl_seat_interface.method_count);
  printf("events callback=%d wm_base=%d output=%d buffer=%d\n",
         wl_callback_interface.event_count,
         xdg_wm_base_interface.event_count,
         wl_output_interface.event_count,
         wl_buffer_interface.event_count);
  /* wrapper 群がリンクできること（参照だけ取る） */
  uintptr_t refs[] = {
    (uintptr_t)(void *)wl_compositor_create_region,
    (uintptr_t)(void *)wl_region_add,
    (uintptr_t)(void *)wl_region_subtract,
    (uintptr_t)(void *)wl_region_destroy,
    (uintptr_t)(void *)wl_surface_damage_buffer,
    (uintptr_t)(void *)wl_surface_set_opaque_region,
    (uintptr_t)(void *)wl_surface_set_input_region,
    (uintptr_t)(void *)wl_surface_set_buffer_transform,
    (uintptr_t)(void *)wl_surface_set_buffer_scale,
    (uintptr_t)(void *)wl_shm_pool_resize,
    (uintptr_t)(void *)xdg_wm_base_destroy,
    (uintptr_t)(void *)xdg_surface_set_window_geometry,
    (uintptr_t)(void *)xdg_toplevel_set_parent,
    (uintptr_t)(void *)xdg_toplevel_set_max_size,
    (uintptr_t)(void *)xdg_toplevel_set_min_size,
    (uintptr_t)(void *)xdg_toplevel_set_maximized,
    (uintptr_t)(void *)xdg_toplevel_unset_maximized,
    (uintptr_t)(void *)xdg_toplevel_set_fullscreen,
    (uintptr_t)(void *)xdg_toplevel_unset_fullscreen,
    (uintptr_t)(void *)xdg_toplevel_set_minimized,
    (uintptr_t)(void *)wl_seat_get_touch,
    (uintptr_t)(void *)wl_seat_release,
    (uintptr_t)(void *)wl_pointer_release,
    (uintptr_t)(void *)wl_keyboard_release,
    (uintptr_t)(void *)wl_touch_add_listener,
    (uintptr_t)(void *)wl_touch_release,
    (uintptr_t)(void *)wl_output_release,
    (uintptr_t)(void *)&touch_listener,
  };
  int nonzero = 0;
  for (size_t i = 0; i < sizeof(refs) / sizeof(refs[0]); i++)
    if (refs[i] != 0) nonzero++;
  printf("refs=%d/%d\n", nonzero, (int)(sizeof(refs) / sizeof(refs[0])));
  return nonzero == (int)(sizeof(refs) / sizeof(refs[0])) ? 0 : 1;
}
`

const skipNoSysroot = !existsSync(sysroot) && 'sysroot が無い'

test('guest wrapper: damage_buffer/set_maximized/region/touch/cfsetspeed がリンクでき interface 表が protocol と一致',
  { skip: skipNoSysroot, timeout: 120000 },
  async () => {
    const dir = mkdtempSync(join(scratch, 'tmp/wrappers-'))
    const src = join(dir, 'main.c')
    const out = join(dir, 'main.wasm')
    writeFileSync(src, SRC)
    execFileSync('clang', [
      '--target=wasm32-unknown-wasip1',
      `--sysroot=${sysroot}`,
      '-resource-dir', sysroot,
      `-I${join(sysroot, 'include/wasm32-wasip1')}`,
      `-I${join(sysroot, 'include')}`,
      `-I${join(root, 'src/avfs/guest')}`,
      `-L${join(sysroot, 'lib/wasm32-wasip1')}`,
      '-Werror=implicit-function-declaration',
      '-Wl,--allow-undefined',
      '-o', out, src,
      join(root, 'src/avfs/guest/wayland-client.c'),
      join(root, 'src/avfs/guest/termios.c')
    ], { stdio: 'pipe', env: { ...process.env, TMPDIR: join(scratch, 'tmp') } })

    let stdout = ''
    const { imports, ttyImports, displayImports, spawnImports, netImports,
      setMemory } = createWasiImports({
        fsSync: {}, args: ['wrappers'],
        stdout: { write: (d) => { stdout += new TextDecoder().decode(d) } },
        stderr: { write: (d) => { stdout += new TextDecoder().decode(d) } }
      })
    const { instance } = await WebAssembly.instantiate(readFileSync(out), {
      wasi_snapshot_preview1: imports,
      avfs_tty: ttyImports,
      avfs_display: displayImports,
      avfs_spawn: spawnImports,
      avfs_net: netImports
    })
    setMemory(instance.exports.memory)
    let code = 0
    try { instance.exports._start() } catch (e) {
      if (e instanceof WasiExit) code = e.code; else throw e
    }
    assert.equal(code, 0, stdout)
    assert.match(stdout, /speeds=9600,9600/)
    assert.match(stdout, /refs=28\/28/)
    const counts = (name) => ({
      methods: INTERFACES[name].requests.length,
      events: INTERFACES[name].events.length
    })
    assert.match(stdout, new RegExp(
      `methods kb=${counts('wl_keyboard').methods} ` +
      `touch=${counts('wl_touch').methods} ` +
      `output=${counts('wl_output').methods} ` +
      `buffer=${counts('wl_buffer').methods} ` +
      `surface=${counts('wl_surface').methods} ` +
      `toplevel=${counts('xdg_toplevel').methods} ` +
      `seat=${counts('wl_seat').methods}`))
    assert.match(stdout, new RegExp(
      `events callback=${counts('wl_callback').events} ` +
      `wm_base=${counts('xdg_wm_base').events} ` +
      `output=${counts('wl_output').events} ` +
      `buffer=${counts('wl_buffer').events}`))
  })
