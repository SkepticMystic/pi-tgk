// The full-screen view: a toolbar, the live picture, and a status line. Forwards mouse and keyboard to the page.

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  decodePrintableKey,
  getCellDimensions,
  isKeyRelease,
  parseKey,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { type Cells, MAX_CELLS, placeholderRows } from "./kitty.ts";
import type { Screen } from "./screen.ts";
import { clamp, isPage, KIND_NAMES, keepsOwnSize, printable } from "./specs.ts";
import type { Dialog, MenuItem, View, Views } from "./views.ts";

const ZOOMS = [0.3, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
const PASTE = /^\x1b\[200~([\s\S]*?)(?:\x1b\[201~)?$/;
const SGR_MOUSE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;
// In regular mode pi leaves the mouse to the terminal, so ask for it while the view is open.
const MOUSE_ON = "\x1b[?1000h\x1b[?1003h\x1b[?1006h";
const MOUSE_OFF = "\x1b[?1016l\x1b[?1006l\x1b[?1003l\x1b[?1000l";
// In fullscreen mode, pi asks tmux for movements only while a button is down, because tmux can lag when it passes on
// all of them. A view needs them for its tooltips.
const MOVES_ON = "\x1b[?1003h";
const MOVES_OFF = "\x1b[?1003l\x1b[?1002h";
// Reports the mouse in pixels instead of cells. A terminal without it would go on sending cells, and iTerm2
// sends points, so use it only where it's known to work.
const MOUSE_PIXELS = "\x1b[?1016h";
// pi reads the reply. It asks only once itself, and the user can change the font size at any time.
const ASK_CELL_SIZE = "\x1b[16t";

export type Key = { key: string; ctrl: boolean; shift: boolean; alt: boolean };
type Button = { label: string; color?: "dim" | "accent"; press: () => void };
/** A point on the screen or the picture. Measured in cells, but not always whole ones. */
type Spot = Pick<TuiMouseEvent, "x" | "y" | "shift" | "alt" | "ctrl">;
type Mouse = Spot & Pick<TuiMouseEvent, "type" | "button" | "wheelDelta">;
/** The least room for a menu's options before other things in its line make way. */
const MENU_ROOM = 12;

export class FullScreen implements Component {
  readonly capturesViewportInput = true;
  #focused = false;
  readonly #view: View;
  readonly #views: Views;
  readonly #screen: Screen;
  readonly #theme: Theme;
  readonly #close: () => void;
  readonly #interrupted: () => void;
  readonly #question: () => string | undefined;
  readonly #browse: (url: string) => Promise<string>;
  readonly #ownsMouse: boolean;
  readonly #asksForMoves: boolean;
  #ignoreMouse: (() => void) | undefined;
  /** Whether the terminal reports the mouse in pixels. */
  readonly #pixels: boolean;
  /** The screen size when the cell size was last asked for. */
  #measured = "";
  /** Everything outside the picture that can be clicked. */
  #hits: Array<{ row: number; from: number; to: number; press: () => void }> = [];
  /** The result of the last button, until the user does something else. */
  #notice: string | undefined;
  #choice = 0;
  /** The zoom level asked for, until the page reports it. */
  #zoomingTo: number | undefined;
  /** The menu that `#choice` belongs to. */
  #menu: View["menu"];
  /** The picture and the space around it, kept because pi renders far more often than they change. */
  #body: readonly string[] = [];
  #bodyKey = "";
  #offset = { x: 0, y: 0 };
  /** Whether the page has the pointer, and whether a button pressed on it is still down. */
  #inside = false;
  #pressed = false;
  /** The first half of a character that takes two UTF-16 units. */
  #half = "";

  constructor(options: {
    view: View;
    views: Views;
    screen: Screen;
    theme: Theme;
    close: () => void;
    /** Called when something else gets the keys. */
    interrupted: () => void;
    /** What the user will be asked after leaving, if anything. */
    question: () => string | undefined;
    /** Opens an address in the user's own browser, and resolves with what to tell them. */
    browse: (url: string) => Promise<string>;
  }) {
    this.#view = options.view;
    this.#views = options.views;
    this.#screen = options.screen;
    this.#theme = options.theme;
    this.#close = options.close;
    this.#interrupted = options.interrupted;
    this.#question = options.question;
    this.#browse = options.browse;
    this.#ownsMouse = options.screen.tui?.mode === "regular";
    this.#asksForMoves = !this.#ownsMouse && options.screen.graphics.tmux;
    if (this.#asksForMoves) {
      this.#screen.write(MOVES_ON);
    }
    this.#pixels = this.#ownsMouse && reportsPixels(options.screen);
    if (this.#ownsMouse) {
      // Before it gets to handleInput(): pi draws everything again after that, and few movements change anything.
      this.#ignoreMouse = options.screen.tui?.addInputListener((data) =>
        this.focused && this.#mouseReport(data) ? { consume: true } : undefined,
      );
      this.#screen.write(this.#pixels ? MOUSE_ON + MOUSE_PIXELS : MOUSE_ON);
      process.once("exit", this.#restoreMouse);
    }
    void this.#views.openFull(this.#view, this.#stage());
  }

  get focused(): boolean {
    return this.#focused;
  }

  /** Set by pi. */
  set focused(focused: boolean) {
    const lost = this.#focused && !focused;
    this.#focused = focused;
    if (lost) {
      // pi is still busy moving the focus, and may give it back.
      queueMicrotask(() => {
        if (!this.#focused) {
          this.#interrupted();
        }
      });
    }
  }

  readonly #restoreMouse = () => {
    process.stdout.write(MOUSE_OFF);
  };

  dispose(): void {
    if (this.#ownsMouse) {
      // Straight to stdout: when pi is shutting down, the screen is already detached.
      this.#restoreMouse();
      process.off("exit", this.#restoreMouse);
      this.#ignoreMouse?.();
    }
    if (this.#asksForMoves) {
      this.#screen.write(MOVES_OFF);
    }
    this.#views.closeFull(this.#view);
  }

  /** The room between the toolbar and the status line. */
  #stage(): Cells {
    return {
      cols: clamp(this.#screen.cols, 8, MAX_CELLS),
      rows: clamp(this.#screen.rows - 2, 2, MAX_CELLS),
    };
  }

  invalidate(): void {}

  render(width: number): string[] {
    const view = this.#view;
    const stage = this.#stage();
    this.#measure();
    this.#views.fitFull(view, stage);
    this.#layOut(view.cells.full, stage.rows, width);
    this.#hits = [];
    return [this.#toolbar(width), ...this.#body, this.#footer(width, stage.rows + 1)];
  }

  /** Changing the font size also changes how many cells fit, so ask for the cell size again when that happens. */
  #measure(): void {
    const size = `${this.#screen.cols}x${this.#screen.rows}`;
    if (this.#pixels && size !== this.#measured) {
      this.#measured = size;
      this.#screen.write(ASK_CELL_SIZE);
    }
  }

  /** Centers the picture on the stage. */
  #layOut(cells: Cells | undefined, rows: number, width: number): void {
    const key = `${width} ${rows} ${cells?.cols} ${cells?.rows}`;
    if (key === this.#bodyKey) {
      return;
    }
    this.#bodyKey = key;
    const picture =
      cells === undefined ? [] : placeholderRows(this.#view.images.full, cells, width);
    this.#offset = {
      x: cells === undefined ? 0 : Math.max(0, Math.floor((width - cells.cols) / 2)),
      y: Math.max(0, Math.floor((rows - picture.length) / 2)),
    };
    const left = " ".repeat(this.#offset.x);
    this.#body = Array.from({ length: rows }, (_, row) => {
      const line = picture[row - this.#offset.y];
      return line === undefined ? " ".repeat(width) : left + line;
    });
  }

  #toolbar(width: number): string {
    const view = this.#view;
    const theme = this.#theme;
    if (!isPage(view.kind)) {
      return pad(
        `${theme.fg("accent", "◆")} ${theme.bold(printable(view.title ?? KIND_NAMES[view.kind]))}`,
        width,
      );
    }
    const { back, forward, loading, zoom = 1, url } = view.page;
    if (Math.abs(zoom - (this.#zoomingTo ?? 0)) < 0.001) {
      this.#zoomingTo = undefined;
    }
    const before: Button[] = [
      { label: "‹ back", color: back ? undefined : "dim", press: () => this.#history(-1) },
      { label: "forward ›", color: forward ? undefined : "dim", press: () => this.#history(1) },
      {
        label: loading ? "✕ stop" : "⟳ reload",
        press: () =>
          loading ? this.#views.input(view, { op: "stop" }) : this.#views.reloadForUser(view),
      },
    ];
    const after: Button[] = [
      { label: "−", press: () => this.#zoom(-1) },
      { label: `${Math.round(zoom * 100)}%`, press: () => this.#zoom(0) },
      { label: "+", press: () => this.#zoom(1) },
      { label: "✕ close", press: this.#close },
    ];
    if (url !== undefined && /^https?:/i.test(url)) {
      const browser = { label: "↗ browser", press: () => this.#openOutside(url) };
      // The way out matters more.
      if (sizeOf([...before, browser, ...after]) <= width) {
        after.splice(-1, 0, browser);
      }
    }
    const start = this.#place(before, 0, 0);
    const room = Math.max(0, width - sizeOf(before) - sizeOf(after));
    const shown = url === undefined || url.startsWith("about:") ? (view.title ?? "") : url;
    const address =
      room > 8 ? pad(theme.fg("muted", printable(shown)), room - 2) + "  " : " ".repeat(room);
    return truncateToWidth(
      start + address + this.#place(after, sizeOf(before) + room, 0),
      width,
      "",
    );
  }

  #openOutside(url: string): void {
    void this.#browse(url).then((message) => {
      this.#notice = message;
      this.#screen.redraw();
    });
  }

  #place(buttons: Button[], from: number, row: number): string {
    let line = "";
    let at = from;
    for (const { label, color, press } of buttons) {
      this.#hits.push({ row, from: at, to: at + visibleWidth(label), press });
      line += `${color === undefined ? label : this.#theme.fg(color, label)}  `;
      at += visibleWidth(label) + 2;
    }
    return line;
  }

  #footer(width: number, row: number): string {
    const theme = this.#theme;
    this.#trackMenu();
    const { dialog, menu, failure, problems, errors, natural, shown, kind, status } = this.#view;
    const hover = this.#notice ?? this.#view.hover;
    if (dialog !== undefined) {
      // The page chooses how long the message is, so it gets what the answer and the keys leave over.
      const typed = [...printable(dialog.answer)]
        .slice(-Math.max(1, Math.floor(width / 4)))
        .join("");
      const answer = `${dialog.kind === "prompt" ? ` ${theme.bold(`${typed}▏`)}` : ""}  `;
      const accept = { color: "accent" as const, press: () => this.#answer(dialog, true) };
      const buttons: Button[] =
        dialog.kind === "alert"
          ? [{ label: "[ Enter: Continue ]", ...accept }]
          : [
              { label: "[ Enter: OK ]", ...accept },
              { label: "[ Esc: Cancel ]", press: () => this.#answer(dialog, false) },
            ];
      const room = width - visibleWidth(answer) - sizeOf(buttons);
      const message = cut(printable(dialog.message), room);
      const at = visibleWidth(message + answer);
      return pad(theme.fg("warning", message) + answer + this.#place(buttons, at, row), width);
    }
    if (menu !== undefined) {
      return pad(this.#menuBar(menu, width, row), width);
    }
    const question = this.#question();
    if (question !== undefined) {
      const rest = "  Esc to answer";
      const message = cut(question, width - rest.length);
      return pad(theme.fg("warning", message + rest), width);
    }
    if (failure !== undefined) {
      return pad(theme.fg("error", `✗ ${printable(failure)}  Esc to return`), width);
    }
    if (hover !== undefined) {
      return pad(printable(hover), width);
    }
    if (problems > 0) {
      const rest = " · Esc to return";
      const message = cut(`✗ ${printable(errors.at(-1) ?? "")}`, width - rest.length);
      return pad(`${theme.fg("error", message)}${theme.fg("dim", rest)}`, width);
    }
    const scale =
      natural !== undefined && shown !== undefined && shown.width < natural.width
        ? `shown at ${Math.max(1, Math.round((shown.width / natural.width) * 100))}% · `
        : "";
    const hint =
      status === "loading"
        ? "Loading… · Esc to return"
        : keepsOwnSize(kind)
          ? `${natural === undefined ? "" : `${natural.width}×${natural.height} · `}${scale}Esc to return`
          : kind === "chart"
            ? "Hover, click, or drag the chart · Esc to return"
            : `Click, scroll, or type · Ctrl+R reloads · Alt+←/→ history · ${this.#screen.graphics.keepsZoomKeys ? "− + above to zoom" : "Ctrl+−/+ zoom"} · Esc to return`;
    return pad(theme.fg("dim", hint), width);
  }

  /** As many options as fit around the chosen one, with arrows to the rest. */
  #menuBar(menu: MenuItem[], width: number, row: number): string {
    const choice = this.#choice;
    let count = `${Math.min(choice + 1, menu.length)} of ${menu.length} · ↑↓ Enter  `;
    let cancel: Button[] = [{ label: "[ Esc: Cancel ]", press: () => this.#pick(menu, undefined) }];
    // Both arrows take three cells, whether or not they're there.
    let room = width - (menu.length > 1 ? 6 : 0) - visibleWidth(count) - sizeOf(cancel);
    if (room < MENU_ROOM) {
      room += visibleWidth(count);
      count = "";
    }
    if (room < MENU_ROOM) {
      room += sizeOf(cancel);
      cancel = [];
    }
    const arrow = (label: string, to: number): Button => ({
      label,
      press: () => {
        if (this.#view.menu === menu) {
          this.#choice = to;
        }
      },
    });
    const options = menu.map(({ id, label }, index): Button => ({
      label: truncateToWidth(printable(label), Math.max(1, room - 2), "…"),
      color: index === choice ? "accent" : undefined,
      press: () => this.#pick(menu, id),
    }));
    const fits = (from: number, to: number) =>
      from >= 0 && to <= options.length && sizeOf(options.slice(from, to)) <= room;
    let [first, end] = [choice, choice + 1];
    for (;;) {
      if (fits(first, end + 1)) {
        end += 1;
      } else if (fits(first - 1, end)) {
        first -= 1;
      } else {
        break;
      }
    }
    const buttons = [
      ...(first > 0 ? [arrow("‹", first - 1)] : []),
      ...options.slice(first, end),
      ...(end < options.length ? [arrow("›", end)] : []),
    ];
    const line = this.#place(buttons, 0, row) + this.#theme.fg("dim", count);
    return line + this.#place(cancel, visibleWidth(line), row);
  }

  // A click can arrive after the page has moved on to another dialog or menu, which it wasn't meant for.
  #answer(dialog: Dialog, accept: boolean): void {
    if (this.#view.dialog === dialog) {
      this.#view.dialog = undefined;
      this.#views.input(this.#view, { op: "dialog", accept, text: dialog.answer });
    }
  }

  #pick(menu: MenuItem[], item: number | undefined): void {
    if (this.#view.menu === menu) {
      this.#view.menu = undefined;
      this.#views.input(this.#view, { op: "menu", item });
    }
  }

  /** A menu opens on its current value. */
  #trackMenu(): void {
    const { menu } = this.#view;
    if (menu !== this.#menu) {
      this.#menu = menu;
      this.#choice = Math.max(0, menu?.findIndex((item) => item.selected) ?? 0);
    }
  }

  #history(delta: number): void {
    this.#views.input(this.#view, { op: "history", delta });
  }

  #zoom(step: number): void {
    const now = this.#zoomingTo ?? this.#view.page.zoom ?? 1;
    const at = ZOOMS.findIndex((level) => level >= now - 0.001);
    const last = ZOOMS.length - 1;
    const level = step === 0 ? 1 : ZOOMS[clamp((at < 0 ? last : at) + step, 0, last)];
    this.#zoomingTo = level;
    this.#views.input(this.#view, { op: "zoom", level });
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) {
      return;
    }
    // pi delivers typed text one UTF-16 unit at a time, so half an emoji waits for the other half.
    if (/^[\ud800-\udbff]$/.test(data)) {
      this.#half = data;
      return;
    }
    if (/^[\udc00-\udfff]$/.test(data)) {
      data = this.#half + data;
    }
    this.#half = "";
    if (this.#mouseReport(data)) {
      return;
    }
    this.#notice = undefined;
    const pasted = PASTE.exec(data)?.[1];
    const pressed = keyFrom(data);
    const { dialog, menu } = this.#view;
    if (dialog !== undefined) {
      this.#dialogKey(dialog, pressed, pasted);
    } else if (menu !== undefined) {
      this.#menuKey(menu, pressed);
    } else if (pasted !== undefined) {
      this.#views.input(this.#view, { op: "text", text: pasted });
    } else if (pressed !== undefined && !this.#shortcut(pressed)) {
      // Emoji, or several characters at once from an input method.
      const typed = pressed.key.length > 1 && !/^[a-z0-9]+$/.test(pressed.key);
      this.#views.input(
        this.#view,
        typed ? { op: "text", text: pressed.key } : { op: "key", ...pressed },
      );
    }
    this.#screen.redraw();
  }

  #shortcut({ key, ctrl, alt }: Key): boolean {
    // Ctrl+C copies from a page. On macOS that takes Cmd+C, which the renderer has no way to receive.
    const copies = isPage(this.#view.kind) && this.#view.open && process.platform !== "darwin";
    if (key === "escape" || (ctrl && key === "c" && !copies)) {
      this.#close();
    } else if (!isPage(this.#view.kind)) {
      return false;
    } else if (alt && (key === "left" || key === "right")) {
      this.#history(key === "left" ? -1 : 1);
    } else if (key === "f5" || (ctrl && key === "r")) {
      this.#views.reloadForUser(this.#view);
    } else if (ctrl && ["=", "+", "-", "0"].includes(key)) {
      this.#zoom(key === "0" ? 0 : key === "-" ? -1 : 1);
    } else {
      return false;
    }
    return true;
  }

  #dialogKey(dialog: Dialog, pressed: Key | undefined, pasted: string | undefined): void {
    const key = pressed?.key;
    if (key === "return" || key === "escape") {
      this.#answer(dialog, key === "return");
    } else if (dialog.kind === "prompt") {
      if (key === "backspace") {
        dialog.answer = [...dialog.answer].slice(0, -1).join("");
      } else if (pasted !== undefined) {
        dialog.answer += printable(pasted);
      } else if (pressed !== undefined && !pressed.ctrl && !pressed.alt) {
        dialog.answer += key === "space" ? " " : [...pressed.key].length === 1 ? pressed.key : "";
      }
    }
  }

  #menuKey(menu: MenuItem[], pressed: Key | undefined): void {
    this.#trackMenu();
    const count = menu.length;
    const key = pressed?.key;
    if (key === "return" || key === "escape") {
      this.#pick(menu, key === "return" ? menu[this.#choice]?.id : undefined);
    } else if (count > 0 && (key === "down" || key === "right" || key === "tab")) {
      this.#choice = (this.#choice + 1) % count;
    } else if (count > 0 && (key === "up" || key === "left")) {
      this.#choice = (this.#choice + count - 1) % count;
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
    // pi reports only whole cells, so aim at the middle.
    return this.#mouse({ ...event, x: event.x + 0.5, y: event.y + 0.5 });
  }

  #mouse(event: Mouse): TuiMouseEventResult {
    if (event.type === "click") {
      return { handled: true, render: false };
    }
    if (event.type === "press") {
      if (this.#notice !== undefined) {
        this.#notice = undefined;
        this.#screen.redraw();
      }
      const hit = this.#hits.find(
        ({ row, from, to }) => Math.floor(event.y) === row && event.x >= from && event.x < to,
      );
      if (hit !== undefined || event.y < 1) {
        if (event.button === "left") {
          hit?.press();
        }
        this.#screen.redraw();
        return { handled: true };
      }
    }
    if (event.type === "wheel") {
      this.#wheel(event, 0, event.wheelDelta ?? 0);
    } else {
      this.#pointer(event);
    }
    return { handled: true, capture: event.type === "press" && this.#pressed, render: false };
  }

  /** Where the pointer is on the picture, in cells, and whether it's on it at all. */
  #aim({ x, y, shift, alt, ctrl }: Spot): { inside: boolean; at: Spot } {
    const { cols, rows } = this.#view.cells.full ?? { cols: 0, rows: 0 };
    const col = x - this.#offset.x;
    const row = y - 1 - this.#offset.y;
    return {
      inside: col >= 0 && col < cols && row >= 0 && row < rows,
      at: { x: col, y: row, shift, alt, ctrl },
    };
  }

  #wheel(spot: Spot, dx: number, dy: number): void {
    const { inside, at } = this.#aim(spot);
    if (inside) {
      this.#views.input(this.#view, { op: "wheel", ...at, dx, dy });
    }
  }

  // The renderer moves positions outside the page to its edge, so a click on the status line would land there.
  // Only a drag that started on the page may leave it.
  #pointer(event: Mouse): void {
    const { inside, at } = this.#aim(event);
    const kind = event.type === "press" || event.type === "release" ? event.type : "move";
    const button = event.button === "none" ? "left" : event.button;
    const dragging = this.#pressed;
    if (kind !== "move") {
      this.#pressed = kind === "press" && inside;
    }
    if (kind === "release" ? dragging : inside || (kind === "move" && dragging)) {
      this.#views.input(this.#view, { op: "pointer", kind, button, ...at });
    }
    if (this.#inside && !inside && !this.#pressed) {
      this.#views.input(this.#view, { op: "pointer", kind: "leave", ...at });
    }
    this.#inside = inside || this.#pressed;
  }

  /** Handles what the terminal sent if it's about the mouse. */
  #mouseReport(data: string): boolean {
    const mouse = SGR_MOUSE.exec(data);
    if (mouse === null) {
      return false;
    }
    this.#rawMouse(Number(mouse[1]), Number(mouse[2]) - 1, Number(mouse[3]) - 1, mouse[4] === "m");
    return true;
  }

  /** `left` and `top` count from 0, in pixels or cells. */
  #rawMouse(code: number, left: number, top: number, released: boolean): void {
    if ((code & 128) !== 0) {
      // Extra buttons such as back and forward; the low bits would make them a left or middle click.
      return;
    }
    const { widthPx, heightPx } = getCellDimensions();
    // Some terminals count pixels from 0 instead of 1.
    const x = this.#pixels ? Math.max(0, left) / widthPx : left + 0.5;
    const y = this.#pixels ? Math.max(0, top) / heightPx : top + 0.5;
    const spot = { x, y, shift: (code & 4) !== 0, alt: (code & 8) !== 0, ctrl: (code & 16) !== 0 };
    if ((code & 64) !== 0) {
      const delta = (code & 1) === 0 ? -3 : 3;
      const sideways = (code & 2) !== 0;
      this.#wheel(spot, sideways ? delta : 0, sideways ? 0 : delta);
      return;
    }
    this.#mouse({
      ...spot,
      type: (code & 32) !== 0 ? "move" : released ? "release" : "press",
      button: (["left", "middle", "right", "none"] as const)[code & 3] ?? "none",
    });
  }
}

function reportsPixels({ graphics }: Screen): boolean {
  // pi assumes 9×18 until the terminal says otherwise, and a wrong size would put every click in the wrong place.
  const { widthPx, heightPx } = getCellDimensions();
  return graphics.pixelMouse && (widthPx !== 9 || heightPx !== 18);
}

/** Turns terminal input into a key the renderer understands. */
export function keyFrom(data: string): Key | undefined {
  const typed = decodePrintableKey(data) ?? (/^[^\x00-\x20\x7f]+$/.test(data) ? data : undefined);
  if (typed !== undefined && typed !== " ") {
    return { key: typed, ctrl: false, shift: false, alt: false };
  }
  let name = parseKey(data);
  if (name === undefined) {
    return undefined;
  }
  const held = { ctrl: false, shift: false, alt: false };
  for (
    let match = /^(ctrl|shift|alt|super)\+(?=.)/.exec(name);
    match !== null;
    match = /^(ctrl|shift|alt|super)\+(?=.)/.exec(name)
  ) {
    if (match[1] !== "super") {
      held[match[1] as keyof typeof held] = true;
    }
    name = name.slice(match[0].length);
  }
  const key = name.toLowerCase();
  if (key === "clear") {
    // Keypad 5 without NumLock. The renderer doesn't know it and would type the word.
    return undefined;
  }
  return { key: key === "enter" ? "return" : key, ...held };
}

/** The room that buttons take, with the space after each. */
function sizeOf(buttons: Button[]): number {
  return buttons.reduce((sum, { label }) => sum + visibleWidth(label) + 2, 0);
}

/** Shortens text to the room that the rest of its line leaves, if any. */
function cut(text: string, room: number): string {
  return truncateToWidth(text, Math.max(0, room), "…");
}

function pad(text: string, width: number): string {
  return truncateToWidth(text, width, "…", true);
}
