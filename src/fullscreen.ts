// The full-screen view: a toolbar, the live picture, and a status line. Forwards mouse and keyboard to the page.

import type { Theme } from '@earendil-works/pi-coding-agent'
import {
  type Component,
  decodePrintableKey,
  isKeyRelease,
  parseKey,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { MAX_CELLS, placeholderRows } from './kitty.ts'
import type { Screen } from './screen.ts'
import { isPage, KIND_NAMES, keepsOwnSize, printable } from './specs.ts'
import type { View, Views } from './views.ts'

const ZOOMS = [0.3, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]
const PASTE = /^\x1b\[200~([\s\S]*?)(?:\x1b\[201~)?$/
const SGR_MOUSE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/
// In regular mode pi leaves the mouse to the terminal, so ask for it while the view is open.
const MOUSE_ON = '\x1b[?1000h\x1b[?1003h\x1b[?1006h'
const MOUSE_OFF = '\x1b[?1006l\x1b[?1003l\x1b[?1000l'

export type Key = { key: string; ctrl: boolean; shift: boolean; alt: boolean }
type Button = { label: string; dim?: boolean; press: () => void }

export class FullScreen implements Component {
  readonly capturesViewportInput = true
  readonly #view: View
  readonly #views: Views
  readonly #screen: Screen
  readonly #theme: Theme
  readonly #close: () => void
  readonly #ownsMouse: boolean
  #hits: Array<{ from: number; to: number; press: () => void }> = []
  #choice = 0
  #offset = { x: 0, y: 0 }

  constructor(options: { view: View; views: Views; screen: Screen; theme: Theme; close: () => void }) {
    this.#view = options.view
    this.#views = options.views
    this.#screen = options.screen
    this.#theme = options.theme
    this.#close = options.close
    this.#ownsMouse = options.screen.tui?.mode === 'regular'
    if (this.#ownsMouse) {
      this.#screen.write(MOUSE_ON)
      process.once('exit', this.#restoreMouse)
    }
  }

  readonly #restoreMouse = () => {
    process.stdout.write(MOUSE_OFF)
  }

  dispose(): void {
    if (this.#ownsMouse) {
      // Straight to stdout: when pi is shutting down, the screen is already detached.
      this.#restoreMouse()
      process.off('exit', this.#restoreMouse)
    }
    this.#views.closeFull(this.#view)
  }

  static stage(screen: Screen): { cols: number; rows: number } {
    return { cols: Math.min(MAX_CELLS, Math.max(8, screen.cols)), rows: Math.min(MAX_CELLS, Math.max(2, screen.rows - 2)) }
  }

  invalidate(): void {}

  render(width: number): string[] {
    const view = this.#view
    const stage = FullScreen.stage(this.#screen)
    this.#views.fitFull(view, stage)
    const cells = view.cells.full
    const picture = cells === undefined ? [] : placeholderRows(view.images.full, cells, width)
    this.#offset = {
      x: cells === undefined ? 0 : Math.max(0, Math.floor((width - cells.cols) / 2)),
      y: Math.max(0, Math.floor((stage.rows - picture.length) / 2)),
    }
    const left = ' '.repeat(this.#offset.x)
    const body = Array.from({ length: stage.rows }, (_, row) => {
      const line = picture[row - this.#offset.y]
      return line === undefined ? ' '.repeat(width) : left + line
    })
    return [this.#toolbar(width), ...body, this.#footer(width)]
  }

  #toolbar(width: number): string {
    const view = this.#view
    const theme = this.#theme
    this.#hits = []
    if (!isPage(view.kind)) {
      return pad(`${theme.fg('accent', '◆')} ${theme.bold(printable(view.title ?? KIND_NAMES[view.kind]))}`, width)
    }
    const { back, forward, loading, zoom = 1, url } = view.page
    const before: Button[] = [
      { label: '‹ back', dim: back !== true, press: () => this.#history(-1) },
      { label: 'forward ›', dim: forward !== true, press: () => this.#history(1) },
      { label: loading ? '✕ stop' : '⟳ reload', press: () => this.#views.input(view, { op: loading ? 'stop' : 'reload' }) },
    ]
    const after: Button[] = [
      { label: '−', press: () => this.#zoom(-1) },
      { label: `${Math.round(zoom * 100)}%`, press: () => this.#zoom(0) },
      { label: '+', press: () => this.#zoom(1) },
      { label: '✕ close', press: this.#close },
    ]
    const size = (buttons: Button[]) => buttons.reduce((sum, { label }) => sum + visibleWidth(label) + 2, 0)
    const start = this.#place(before, 0)
    const room = Math.max(0, width - size(before) - size(after))
    const shown = url === undefined || url.startsWith('about:') ? (view.title ?? '') : url
    const address = room > 8 ? pad(theme.fg('muted', printable(shown)), room - 2) + '  ' : ' '.repeat(room)
    return truncateToWidth(start + address + this.#place(after, size(before) + room), width, '')
  }

  #place(buttons: Button[], from: number): string {
    let line = ''
    let at = from
    for (const { label, dim, press } of buttons) {
      this.#hits.push({ from: at, to: at + visibleWidth(label), press })
      line += `${dim ? this.#theme.fg('dim', label) : label}  `
      at += visibleWidth(label) + 2
    }
    return line
  }

  #footer(width: number): string {
    const theme = this.#theme
    const { dialog, menu, hover, failure, natural, kind, status } = this.#view
    if (dialog !== undefined) {
      const answer = dialog.kind === 'prompt' ? ` ${theme.bold(`${printable(dialog.answer)}▏`)}` : ''
      const keys = dialog.kind === 'alert' ? 'Enter to continue' : 'Enter for OK · Esc to cancel'
      return pad(`${theme.fg('warning', printable(dialog.message))}${answer}  ${theme.fg('dim', keys)}`, width)
    }
    if (menu !== undefined) {
      const item = menu[this.#choice]
      return pad(
        `${theme.fg('accent', `‹ ${printable(item?.label ?? '')} ›`)}  ${theme.fg('dim', `${this.#choice + 1} of ${menu.length} · ↑↓ to choose · Enter to select · Esc to cancel`)}`,
        width,
      )
    }
    if (failure !== undefined) {
      return pad(theme.fg('error', `✗ ${printable(failure)}  Esc to return`), width)
    }
    if (hover !== undefined) {
      return pad(printable(hover), width)
    }
    const hint =
      status === 'loading'
        ? 'Loading… · Esc to return'
        : keepsOwnSize(kind)
          ? `${natural === undefined ? '' : `${natural.width}×${natural.height} · `}Esc to return`
          : kind === 'chart'
            ? 'Hover, click, or drag the chart · Esc to return'
            : 'Click, scroll, or type · Ctrl+R reloads · Alt+←/→ history · Ctrl+−/+ zoom · Esc to return'
    return pad(theme.fg('dim', hint), width)
  }

  #history(delta: number): void {
    this.#views.input(this.#view, { op: 'history', delta })
  }

  #zoom(step: number): void {
    const now = this.#view.page.zoom ?? 1
    const at = ZOOMS.findIndex(level => level >= now - 0.001)
    const level = step === 0 ? 1 : ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, (at < 0 ? ZOOMS.length - 1 : at) + step))]
    this.#views.input(this.#view, { op: 'zoom', level })
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) {
      return
    }
    const mouse = SGR_MOUSE.exec(data)
    if (mouse !== null) {
      this.#rawMouse(Number(mouse[1]), Number(mouse[2]) - 1, Number(mouse[3]) - 1, mouse[4] === 'm')
      return
    }
    const pasted = PASTE.exec(data)?.[1]
    const pressed = keyFrom(data)
    const { dialog, menu } = this.#view
    if (dialog !== undefined) {
      this.#dialogKey(pressed, pasted)
    } else if (menu !== undefined) {
      this.#menuKey(menu.length, pressed)
    } else if (pasted !== undefined) {
      this.#views.input(this.#view, { op: 'text', text: pasted })
    } else if (pressed !== undefined && !this.#shortcut(pressed)) {
      // Input methods can deliver several characters at once.
      const typed = [...pressed.key].length > 1 && !/^[a-z0-9]+$/.test(pressed.key)
      this.#views.input(this.#view, typed ? { op: 'text', text: pressed.key } : { op: 'key', ...pressed })
    }
    this.#screen.redraw()
  }

  #shortcut({ key, ctrl, alt }: Key): boolean {
    if (key === 'escape' || (ctrl && key === 'c')) {
      this.#close()
    } else if (!isPage(this.#view.kind)) {
      return false
    } else if (alt && (key === 'left' || key === 'right')) {
      this.#history(key === 'left' ? -1 : 1)
    } else if (key === 'f5' || (ctrl && key === 'r')) {
      this.#views.input(this.#view, { op: 'reload' })
    } else if (ctrl && ['=', '+', '-', '0'].includes(key)) {
      this.#zoom(key === '0' ? 0 : key === '-' ? -1 : 1)
    } else {
      return false
    }
    return true
  }

  #dialogKey(pressed: Key | undefined, pasted: string | undefined): void {
    const dialog = this.#view.dialog
    if (dialog === undefined) {
      return
    }
    const key = pressed?.key
    if (key === 'return' || key === 'escape') {
      this.#view.dialog = undefined
      this.#views.input(this.#view, { op: 'dialog', accept: key === 'return', text: dialog.answer })
    } else if (dialog.kind === 'prompt') {
      if (key === 'backspace') {
        dialog.answer = [...dialog.answer].slice(0, -1).join('')
      } else if (pasted !== undefined) {
        dialog.answer += printable(pasted)
      } else if (pressed !== undefined && !pressed.ctrl && !pressed.alt) {
        dialog.answer += key === 'space' ? ' ' : [...pressed.key].length === 1 ? pressed.key : ''
      }
    }
  }

  #menuKey(count: number, pressed: Key | undefined): void {
    const key = pressed?.key
    if (key === 'return' || key === 'escape') {
      const item = key === 'return' ? this.#view.menu?.[this.#choice]?.id : undefined
      this.#view.menu = undefined
      this.#choice = 0
      this.#views.input(this.#view, { op: 'menu', item })
    } else if (count > 0 && (key === 'down' || key === 'right' || key === 'tab')) {
      this.#choice = (this.#choice + 1) % count
    } else if (count > 0 && (key === 'up' || key === 'left')) {
      this.#choice = (this.#choice + count - 1) % count
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
    if (event.type === 'click') {
      return { handled: true, render: false }
    }
    if (event.type === 'press' && event.y === 0) {
      this.#hits.find(({ from, to }) => event.x >= from && event.x < to)?.press()
      return { handled: true }
    }
    const { shift, alt, ctrl } = event
    // Aim at the middle of the cell; the terminal doesn't report anything finer.
    const at = { x: event.x - this.#offset.x + 0.5, y: event.y - 1 - this.#offset.y + 0.5, shift, alt, ctrl }
    if (event.type === 'wheel') {
      this.#views.input(this.#view, { op: 'wheel', ...at, dx: 0, dy: event.wheelDelta ?? 0 })
    } else {
      const kind = event.type === 'press' || event.type === 'release' ? event.type : 'move'
      const button = event.button === 'none' ? 'left' : event.button
      this.#views.input(this.#view, { op: 'pointer', kind, button, ...at })
    }
    return { handled: true, capture: event.type === 'press', render: false }
  }

  #rawMouse(code: number, x: number, y: number, released: boolean): void {
    const button = (['left', 'middle', 'right', 'none'] as const)[code & 3] ?? 'none'
    const wheel = (code & 64) !== 0
    this.handleMouse({
      type: wheel ? 'wheel' : (code & 32) !== 0 ? 'move' : released ? 'release' : 'press',
      button: wheel ? 'none' : button,
      x,
      y,
      screenX: x,
      screenY: y,
      width: this.#screen.cols,
      height: this.#screen.rows,
      shift: (code & 4) !== 0,
      alt: (code & 8) !== 0,
      ctrl: (code & 16) !== 0,
      ...(wheel ? { wheelDelta: (code & 1) === 0 ? -3 : 3 } : {}),
    })
  }
}

/** Turns terminal input into a key the renderer understands. */
export function keyFrom(data: string): Key | undefined {
  const typed = decodePrintableKey(data) ?? (/^[^\x00-\x20\x7f]+$/.test(data) ? data : undefined)
  if (typed !== undefined && typed !== ' ') {
    return { key: typed, ctrl: false, shift: false, alt: false }
  }
  let name = parseKey(data)
  if (name === undefined) {
    return undefined
  }
  const held = { ctrl: false, shift: false, alt: false }
  for (
    let match = /^(ctrl|shift|alt|super)\+(?=.)/.exec(name);
    match !== null;
    match = /^(ctrl|shift|alt|super)\+(?=.)/.exec(name)
  ) {
    if (match[1] !== 'super') {
      held[match[1] as keyof typeof held] = true
    }
    name = name.slice(match[0].length)
  }
  const key = name.toLowerCase()
  return { key: key === 'enter' ? 'return' : key, ...held }
}

function pad(text: string, width: number): string {
  return truncateToWidth(text, width, '…', true)
}
