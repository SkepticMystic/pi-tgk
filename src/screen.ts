// The terminal side: decides whether pictures can be drawn, and writes them.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { TUI, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui";
import type { Config } from "./config.ts";
import { type Cells, imageIn, type Pixels, remove, transmit } from "./kitty.ts";

const run = promisify(execFile);
// Asks the terminal whether it works. It answers in order, so the answer also says that it has read all the rest.
const ASK = "\x1b[5n";
const ANSWER = "\x1b[0n";
const ANSWER_MS = 2000;

export type Graphics = {
  /** How to get frames from the renderer, or `none` if this terminal can't show live views. */
  mode: "shm" | "png" | "none";
  tmux: boolean;
  /** Whether pi runs on another machine than the terminal, over SSH. */
  remote: boolean;
  /** Whether the terminal can report the mouse in pixels. */
  pixelMouse: boolean;
  /** Whether the terminal keeps Ctrl+− and Ctrl++ for its own font size. */
  keepsZoomKeys: boolean;
  /** The terminal's name, for people to read. */
  terminal: string;
  /** Why the mode was chosen, for `/tgk status`. */
  reason: string;
};

export type Environment = Readonly<Record<string, string | undefined>>;
export type TmuxInfo = { client: string; passthrough: "off" | "on" | "all" };

// Terminals known to draw Unicode placeholders. WezTerm, for one, supports Kitty graphics without them.
function terminalOf(env: Environment): string | undefined {
  const program = env.TERM_PROGRAM?.toLowerCase() ?? "";
  const term = env.TERM?.toLowerCase() ?? "";
  // Multiplexing apps come first: variables from the terminal around them can leak in.
  if (env.HC_TERMINAL_ID || program === "herdr") return "Herdr";
  if (env.CMUX_SURFACE_ID) return "cmux";
  // tmux gives the name the terminal reports for itself, with its version: "iTerm2 3.6.1 xterm-256color".
  if (/^rex\b/.test(program)) return "Rex";
  if (program === "ghostty" || term.includes("ghostty")) return "Ghostty";
  if (/^iterm(?:2|\.app)\b/.test(program) || env.LC_TERMINAL?.toLowerCase() === "iterm2")
    return "iTerm2";
  if (term.includes("kitty")) return "kitty";
  return undefined;
}

export function chooseGraphics(
  env: Environment,
  config: Pick<Config, "graphics" | "transport">,
  tmux?: TmuxInfo,
): Graphics {
  const inTmux = tmux !== undefined;
  const terminal = inTmux
    ? terminalOf({ TERM: tmux.client, TERM_PROGRAM: tmux.client })
    : terminalOf(env);
  const remote = Boolean(env.SSH_CONNECTION || env.SSH_TTY);
  // Shared memory and a mouse in pixels go wrong without a sign of it, so use them only where they're known to work.
  const proven = !inTmux && (terminal === "Ghostty" || terminal === "kitty");
  const choice = (mode: Graphics["mode"], reason: string): Graphics => ({
    mode,
    tmux: inTmux,
    remote,
    pixelMouse: proven,
    // On macOS it uses Cmd for them.
    keepsZoomKeys: terminal === "Ghostty" && process.platform !== "darwin",
    terminal: `${terminal ?? "unrecognized terminal"}${inTmux ? " in tmux" : ""}`,
    reason,
  });
  if (config.graphics === "off") {
    return choice("none", 'turned off by the "graphics" setting');
  }
  if (inTmux && tmux.passthrough === "off") {
    return choice("none", "tmux blocks graphics; run: tmux set -g allow-passthrough all");
  }
  if (!inTmux && (env.ZELLIJ || env.STY)) {
    return choice("none", "Zellij and screen don’t pass graphics through");
  }
  if (terminal === undefined && config.graphics !== "on") {
    return choice(
      "none",
      'not known to draw Unicode placeholders; set "graphics": "on" to try anyway',
    );
  }
  // With "on", tmux drops what a hidden window sends and says nothing.
  const lossy =
    tmux?.passthrough === "on"
      ? '; tmux loses pictures sent while its window is hidden, unless allow-passthrough is "all"'
      : "";
  if (config.transport !== "auto") {
    return choice(config.transport, `set by "transport"${lossy}`);
  }
  // A frame in shared memory leaks if the terminal never reads it.
  const local = proven && !remote;
  return choice(
    local ? "shm" : "png",
    `${local ? "local terminal" : remote ? "over SSH" : "inline pixels"}${lossy}`,
  );
}

export async function detectGraphics(
  config: Pick<Config, "graphics" | "transport">,
): Promise<Graphics> {
  const { env } = process;
  if (!env.TMUX) {
    return chooseGraphics(env, config);
  }
  const ask = async (args: string[]) => {
    try {
      return (await run("tmux", args, { timeout: 1000 })).stdout.trim();
    } catch {
      return "";
    }
  };
  const pane = env.TMUX_PANE ? ["-t", env.TMUX_PANE] : [];
  const [client, passthrough] = await Promise.all([
    ask(["display-message", "-p", ...pane, "#{client_termtype} #{client_termname}"]),
    ask(["show-options", "-Apv", ...pane, "allow-passthrough"]),
  ]);
  return chooseGraphics(env, config, {
    client,
    passthrough: passthrough === "on" || passthrough === "all" ? passthrough : "off",
  });
}

export class Screen {
  graphics: Graphics = {
    mode: "none",
    tmux: false,
    remote: false,
    pixelMouse: false,
    keepsZoomKeys: false,
    terminal: "unknown",
    reason: "not checked yet",
  };
  #tui: TUI | undefined;
  #stopListening: (() => void) | undefined;
  #asked = 0;
  #answered = 0;
  #waiting: Array<{ number: number; resolve: (read: boolean) => void }> = [];

  /** `listen` must outlast the renderer behind `tui`: pi replaces that one when the user changes its mode. */
  attach(tui: TUI, listen: ExtensionUIContext["onTerminalInput"]): void {
    this.detach();
    this.#tui = tui;
    this.#stopListening = listen((data) => {
      if (data !== ANSWER || this.#asked === 0) {
        return undefined;
      }
      this.#caughtUpTo(Math.min(this.#asked, this.#answered + 1), true);
      return { consume: true };
    });
  }

  detach(): void {
    this.#stopListening?.();
    this.#stopListening = undefined;
    this.#tui = undefined;
    this.stopWaiting();
  }

  /** Gives up on the answers that haven't come. */
  stopWaiting(): void {
    this.#caughtUpTo(this.#asked, false);
  }

  get tui(): TUI | undefined {
    return this.#tui;
  }

  get canDraw(): boolean {
    return this.graphics.mode !== "none";
  }

  get rows(): number {
    return this.#tui?.terminal.rows ?? process.stdout.rows ?? 40;
  }

  get cols(): number {
    return this.#tui?.terminal.columns ?? process.stdout.columns ?? 100;
  }

  /** Images belong to one terminal screen, so they must be sent again when this changes. */
  get surface(): string {
    return this.#tui?.mode ?? "";
  }

  redraw(): void {
    this.#tui?.requestRender();
  }

  /** Redraws everything, including replies, which pi otherwise keeps as they were first drawn. */
  refresh(): void {
    this.#tui?.invalidate();
    this.redraw();
  }

  /**
   * The images with at least one row on the screen, or undefined if pi can't say. In regular mode the screen is
   * the end of the transcript: only the terminal knows when the user has scrolled back.
   */
  get imagesShown(): Set<number> | undefined {
    const tui = this.#tui as
      | (Partial<Pick<TuiAltScreen, "getScreenLines">> &
          Partial<Pick<TuiMainScreen, "captureRenderState">>)
      | undefined;
    let lines = tui?.getScreenLines?.();
    if (lines === undefined) {
      const state = tui?.captureRenderState?.();
      lines = state?.previousLines.slice(state.previousViewportTop);
    }
    return lines && new Set(lines.map(imageIn).filter((id) => id !== undefined));
  }

  /** Returns false if there is no terminal to draw on. */
  draw(id: number, cells: Cells, pixels: Pixels): boolean {
    if (this.#tui === undefined || !this.canDraw) {
      return false;
    }
    // One write per picture: pi writes whole frames too, so the two can't interleave.
    this.#tui.terminal.write(transmit(id, cells, pixels, this.graphics.tmux));
    return true;
  }

  remove(id: number): void {
    if (this.canDraw) {
      this.#tui?.terminal.write(remove(id, this.graphics.tmux));
    }
  }

  write(data: string): void {
    this.#tui?.terminal.write(data);
  }

  /**
   * Resolves once the terminal has read the frames in shared memory that it was told of, so a slow one lowers the
   * frame rate instead of queueing them. Only their names are written, and thousands of those fit in its input.
   * Pixels don't, so pi can't write them faster than the terminal reads. False means that it never said so.
   */
  async caughtUp(): Promise<boolean> {
    // pi turns this protocol off when it's about to stop reading. The answer would then go to the shell, or to a
    // program that pi started.
    if (this.graphics.mode !== "shm" || this.#tui?.terminal.kittyProtocolActive !== true) {
      return true;
    }
    this.#asked += 1;
    const number = this.#asked;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    this.#waiting.push({ number, resolve });
    // An answer can get lost.
    const timer = setTimeout(
      () => this.#caughtUpTo(Math.max(this.#answered, number), false),
      ANSWER_MS,
    ).unref();
    this.#tui.terminal.write(ASK);
    const read = await promise;
    clearTimeout(timer);
    return read;
  }

  #caughtUpTo(answered: number, read: boolean): void {
    this.#answered = answered;
    const ready = this.#waiting.filter(({ number }) => number <= answered);
    this.#waiting = this.#waiting.filter(({ number }) => number > answered);
    for (const { resolve } of ready) {
      resolve(read);
    }
  }
}
