// Runs pi with this checkout in a real terminal on a display of its own, and drives it as a user would:
// X11 keys and mouse in, screenshots out. The model is a script (model.ts); everything else is real.

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { test as base } from "vite-plus/test";
import { Model, type Turn } from "./model.ts";
import { Shot } from "./shot.ts";

const exec = promisify(execFile);
export const REPO = join(import.meta.dirname, "..");
export const PI = join(REPO, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
/** Where the image keeps the release that src/install.ts pins. */
export const RELEASES = "/opt/tgk";
const OUT = process.env.E2E_OUT ?? join(tmpdir(), "e2e-out");
const WAIT_MS = 20_000;
// Colors that no theme has, and that stay apart when a terminal smooths their edges.
export const RED = "#ff2040";
export const GREEN = "#00d040";
export const BLUE = "#2040ff";
export const CYAN = "#00e0ff";
export const YELLOW = "#ffe000";
export const PINK = "#ff00ff";
// xdotool can type any character, but one without a key gets one on the spot, and terminals miss that.
const EXTRA_KEYS = { é: "eacute", 漢: "U6F22", "😀": "U1F600" };

export type Terminal = "ghostty" | "kitty" | "wezterm" | "xterm";
export type Options = {
  terminal?: Terminal;
  /** What runs between the terminal and pi. */
  via?: "tmux" | "ssh";
  mode?: "fullscreen" | "regular";
  /** The background color of Ghostty or kitty. */
  background?: string;
  /** tgk.json. */
  config?: Record<string, unknown>;
  /** Extra arguments for pi. */
  args?: string[];
  /** Extra variables for pi. */
  env?: Record<string, string>;
  /** Extra lines for ~/.tmux.conf, after the ones the README asks for. */
  tmux?: string;
  /** Carry on in the folders of a session that has ended, as the same user would. */
  after?: Pick<Session, "home">;
  /** Leaves it to pi's settings to load the extension, instead of taking the one in this checkout. */
  installed?: boolean;
  /** Goes back to a shell when pi ends, instead of closing the terminal. */
  shell?: boolean;
};

/** Fills `home` with what pi needs to talk to this model, with the renderer already downloaded. */
export async function setUp(
  home: string,
  model: Model,
  config: Record<string, unknown> = {},
): Promise<void> {
  const agent = join(home, "agent");
  await mkdir(join(home, "work"), { recursive: true });
  await mkdir(join(agent, "tgk"), { recursive: true });
  const releases = join(agent, "tgk/releases");
  if (!existsSync(releases)) await symlink(RELEASES, releases);
  const json = (name: string, value: unknown) =>
    writeFile(join(agent, name), JSON.stringify(value));
  await json("tgk.json", config);
  await json("models.json", { providers: { scripted: model.provider } });
  if (!existsSync(join(agent, "settings.json"))) {
    await json("settings.json", {
      defaultProvider: "scripted",
      defaultModel: "scripted",
      lastChangelogVersion: "999.0.0",
      quietStartup: true,
    });
  }
}

export class Session {
  readonly model: Model;
  /** HOME, pi's folder, and the project folder pi runs in. */
  readonly home: string;
  readonly agent: string;
  readonly work: string;
  readonly options: Options;
  readonly #env: NodeJS.ProcessEnv;
  readonly #children: ChildProcess[] = [];
  #terminal: ChildProcess | undefined;
  #asked = 0;
  /** What the terminal itself has to say. */
  readonly #log: Buffer[] = [];

  private constructor(home: string, model: Model, options: Options, env: NodeJS.ProcessEnv) {
    this.home = home;
    this.agent = join(home, "agent");
    this.work = join(home, "work");
    this.model = model;
    this.options = options;
    this.#env = env;
  }

  /** `name` is for what's kept if it doesn't start. */
  static async start(options: Options, name: string): Promise<Session> {
    const home = options.after?.home ?? (await mkdtemp(join(tmpdir(), "e2e-")));
    const session = new Session(home, await Model.start(), options, {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      COLORTERM: "truecolor",
      XDG_RUNTIME_DIR: home,
      LIBGL_ALWAYS_SOFTWARE: "1",
      // Each terminal would otherwise take every core for its software OpenGL.
      LP_NUM_THREADS: "2",
      NO_AT_BRIDGE: "1",
    });
    try {
      await session.#prepare();
      await session.#display();
      await session.#open();
    } catch (error) {
      await session.save(name).finally(() => session.stop());
      throw error;
    }
    return session;
  }

  async #prepare(): Promise<void> {
    const {
      config = {},
      args = [],
      env = {},
      mode = "fullscreen",
      installed = false,
      shell,
    } = this.options;
    await setUp(this.home, this.model, config);
    for (const file of ["ready", "answered"]) await rm(join(this.home, file), { force: true });
    await writeFile(
      join(this.home, "ready.ts"),
      // pi looks up completions in the background, and Return right after typing could pick one that is out of date.
      `import { appendFileSync, writeFileSync } from "node:fs";
export default (pi) => {
  pi.on("agent_settled", () => appendFileSync(${JSON.stringify(join(this.home, "answered"))}, "."));
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode === "tui") {
      ctx.ui.addAutocompleteProvider((all) => ({
        getSuggestions: async () => null,
        applyCompletion: (...given) => all.applyCompletion(...given),
      }));
    }
    writeFileSync(${JSON.stringify(join(this.home, "ready"))}, "");
  });
};`,
    );
    const exported = { PI_CODING_AGENT_DIR: this.agent, PI_OFFLINE: "1", ...env };
    const command = [
      process.execPath,
      PI,
      "--tui-mode",
      mode,
      ...(installed ? [] : ["-e", join(REPO, "src/index.ts")]),
      "-e",
      join(this.home, "ready.ts"),
      ...args,
    ];
    await writeFile(
      join(this.home, "pi.sh"),
      `#!/bin/bash
${Object.entries(exported)
  .map(([name, value]) => `export ${name}=${quote(value)}`)
  .join("\n")}
cd ${quote(this.work)}
${command.map(quote).join(" ")} 2>${quote(join(this.home, "pi.err"))}
echo $? >${quote(join(this.home, "exit"))}
${shell ? "PS1='$ ' exec bash --norc" : ""}
`,
    );
    await chmod(join(this.home, "pi.sh"), 0o755);
    await rm(join(this.home, "exit"), { force: true });
  }

  /** Starts an X server on a free display, with a window manager so that windows get the focus. */
  async #display(): Promise<void> {
    const server = spawn(
      "Xvfb",
      ["-displayfd", "3", "-screen", "0", "1280x900x24", "-nolisten", "tcp", "-noreset"],
      { stdio: ["ignore", "ignore", "ignore", "pipe"] },
    );
    this.#children.push(server);
    const number = await new Promise<string>((resolve, reject) => {
      server.stdio[3]!.once("data", (data: Buffer) => resolve(data.toString().trim()));
      server.once("error", reject);
      server.once("exit", () => reject(new Error("Xvfb didn't start")));
    });
    this.#env.DISPLAY = `:${number}`;
    const keys = Object.values(EXTRA_KEYS).flatMap((name, at) => [
      "-e",
      `keycode ${200 + at} = ${name}`,
    ]);
    await exec("xmodmap", keys, { env: this.#env });
    this.#children.push(spawn("openbox", [], { env: this.#env, stdio: "ignore" }));
  }

  async #open(): Promise<void> {
    const { terminal = "ghostty", via, tmux = "", background = "#1e1e2e" } = this.options;
    let inside = [join(this.home, "pi.sh")];
    if (via === "tmux") {
      await writeFile(
        join(this.home, ".tmux.conf"),
        `set -g allow-passthrough all\nset -g default-terminal tmux-256color\nset -as terminal-features ",*:RGB"\n${tmux}\n`,
      );
      inside = ["tmux", "-S", join(this.home, "tmux"), "new-session", ...inside];
    } else if (via === "ssh") {
      inside = await this.#ssh(inside);
    }
    const [command, ...args] = terminalCommand(terminal, this.home, inside, background);
    // A group of its own, so that everything in it can be stopped together.
    this.#terminal = spawn(command!, args, {
      env: this.#env,
      cwd: this.home,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.#terminal.stdout!.on("data", (data) => this.#log.push(data));
    this.#terminal.stderr!.on("data", (data) => this.#log.push(data));
    this.#children.push(this.#terminal);
    await this.#wait("pi to start", () => existsSync(join(this.home, "ready")), 40_000);
    await sleep(300);
  }

  /** An SSH server for this session alone, on a port of its own. */
  async #ssh(command: string[]): Promise<string[]> {
    const key = join(this.home, "key");
    if (!existsSync(key)) await exec("ssh-keygen", ["-qt", "ed25519", "-N", "", "-f", key]);
    await copyFile(`${key}.pub`, join(this.home, "authorized"));
    const port = await freePort();
    const server = spawn(
      "/usr/sbin/sshd",
      // prettier-ignore
      ["-D", "-e", "-f", "/dev/null", "-p", String(port), "-h", key, "-o", "ListenAddress=127.0.0.1",
       "-o", `AuthorizedKeysFile=${join(this.home, "authorized")}`, "-o", "StrictModes=no",
       "-o", "PidFile=none", "-o", "UsePAM=no"],
      { stdio: "ignore" },
    );
    this.#children.push(server);
    await until("sshd", () =>
      exec("bash", ["-c", `</dev/tcp/127.0.0.1/${port}`]).then(
        () => true,
        () => false,
      ),
    );
    // prettier-ignore
    return ["ssh", "-tt", "-p", String(port), "-i", key, "-o", "StrictHostKeyChecking=no",
            "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "127.0.0.1", ...command];
  }

  // ── Input ────────────────────────────────────────────────────────────────────────────────

  async xdotool(...args: Array<string | number>): Promise<string> {
    return (await exec("xdotool", args.map(String), { env: this.#env })).stdout.trim();
  }

  /** Types ASCII, é, 漢 and 😀. Paste anything else. */
  async type(text: string): Promise<void> {
    await this.xdotool("type", "--delay", 12, "--", text);
  }

  /** Presses keys by their X names, such as `Return`, `Escape` or `ctrl+alt+g`. */
  async key(...keys: string[]): Promise<void> {
    await this.xdotool("key", "--delay", 40, ...keys);
  }

  /** Types a line and sends it. */
  async enter(text: string): Promise<void> {
    await this.type(text);
    await this.key("Return");
  }

  /** Sends a prompt, which the model answers with these turns, one for each request pi makes. */
  async ask(prompt: string, ...turns: Turn[]): Promise<void> {
    // pi would make a prompt part of a turn that is still going, and that turn would get the answers meant for this one.
    await this.answered();
    this.model.turns.push(...turns);
    this.#asked += 1;
    await this.enter(prompt);
  }

  /**
   * Waits until every prompt has been answered. Until then the transcript can move, and a click during that is a
   * drag that selects text.
   */
  async answered(): Promise<void> {
    await this.#wait("pi to answer", async () => {
      const marks = await readFile(join(this.home, "answered"), "utf8").catch(() => "");
      return marks.length >= this.#asked;
    });
  }

  async move({ x, y }: Point): Promise<void> {
    // Two steps, as a pointer that jumps once can land before the terminal has seen it enter.
    await this.xdotool("mousemove", Math.round(x) - 3, Math.round(y) - 3);
    await this.xdotool("mousemove", Math.round(x), Math.round(y));
  }

  async click(at: Point, button = 1): Promise<void> {
    await this.move(at);
    await this.xdotool("mousedown", button);
    await sleep(60);
    await this.xdotool("mouseup", button);
  }

  async drag(from: Point, to: Point): Promise<void> {
    await this.move(from);
    await this.xdotool("mousedown", 1);
    for (let step = 1; step <= 5; step += 1) {
      const at = (a: number, b: number) => Math.round(a + ((b - a) * step) / 5);
      await this.xdotool("mousemove", at(from.x, to.x), at(from.y, to.y));
      await sleep(40);
    }
    await this.xdotool("mouseup", 1);
  }

  /** Turns the wheel towards the user, or away with a negative number. */
  async wheel(at: Point, notches: number): Promise<void> {
    await this.move(at);
    await this.xdotool("click", "--repeat", Math.abs(notches), "--delay", 40, notches > 0 ? 5 : 4);
  }

  /** The terminal's window. */
  async window(): Promise<string> {
    return until("a window", async () =>
      (
        await this.xdotool(
          "search",
          "--onlyvisible",
          "--class",
          "ghostty|kitty|wezterm|xterm",
        ).catch(() => "")
      )
        .split("\n")
        .at(-1),
    );
  }

  async resize(width: number, height: number): Promise<void> {
    await this.xdotool("windowsize", await this.window(), width, height);
  }

  // ── Output ───────────────────────────────────────────────────────────────────────────────

  async shot(): Promise<Shot> {
    return Shot.take(this.#env);
  }

  /** Waits for `check` to find something in a screenshot, and returns it. */
  async until<T>(what: string, check: (shot: Shot) => T, timeout?: number): Promise<Found<T>> {
    return this.#wait(what, async () => check(await this.shot()), timeout);
  }

  /** Waits, but not for a terminal that has closed. */
  async #wait<T>(
    what: string | (() => string),
    check: () => T,
    timeout?: number,
  ): Promise<Found<T>> {
    return until(
      what,
      () => {
        if (this.#terminal?.exitCode !== null) {
          throw new Error(
            `The terminal closed while waiting for ${typeof what === "string" ? what : what()}`,
          );
        }
        return check();
      },
      timeout,
    );
  }

  /** Waits for a solid area of this color, which has stopped moving, and returns where it is. */
  async sees(color: string, { timeout = WAIT_MS } = {}): Promise<Box> {
    let last = "";
    return this.#wait(
      `${color} on the screen`,
      async () => {
        const box = (await this.shot()).box(color);
        const key = JSON.stringify(box);
        const still = key === last;
        last = key;
        return still ? box : undefined;
      },
      timeout,
    );
  }

  /** Waits until this color has left the screen. */
  async gone(color: string, timeout?: number): Promise<void> {
    await this.until(`${color} to go`, (shot) => shot.box(color) === undefined, timeout);
  }

  /** What the terminal shows, as text, with a ▓ for each cell of a picture. Only kitty and tmux can tell. */
  async text(): Promise<string> {
    const { stdout } =
      this.options.via === "tmux"
        ? await exec("tmux", ["-S", join(this.home, "tmux"), "capture-pane", "-p"])
        : await exec("kitten", ["@", "--to", `unix:${join(this.home, "kitty")}`, "get-text"], {
            env: this.#env,
          });
    return stdout.replace(/\u{10eeee}\p{M}*/gu, "▓");
  }

  async reads(text: string | RegExp, timeout?: number): Promise<string> {
    let seen = "";
    return this.#wait(
      () => `${text} in:\n${seen}`,
      async () => {
        seen = await this.text();
        return (typeof text === "string" ? seen.includes(text) : text.test(seen))
          ? seen
          : undefined;
      },
      timeout,
    );
  }

  /** Runs a tmux command in this session's server. */
  async tmux(...args: string[]): Promise<string> {
    return (await exec("tmux", ["-S", join(this.home, "tmux"), ...args])).stdout.trim();
  }

  async copy(text: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      // It stays behind to hand out the text, so don't wait for its output.
      const child = spawn("xclip", ["-selection", "clipboard"], {
        env: this.#env,
        stdio: ["pipe", "ignore", "ignore"],
      });
      child.once("error", reject).once("exit", () => resolve());
      child.stdin!.end(text);
    });
  }

  async clipboard(): Promise<string> {
    return exec("xclip", ["-selection", "clipboard", "-o"], { env: this.#env }).then(
      ({ stdout }) => stdout,
      () => "",
    );
  }

  /** Processes whose command line mentions this session's folder and matches `pattern`. */
  async processes(pattern: RegExp): Promise<number[]> {
    const { stdout } = await exec("ps", ["-eo", "pid=,args=", "-ww"]);
    return stdout
      .split("\n")
      .filter((line) => line.includes(this.home) && pattern.test(line))
      .map((line) => Number.parseInt(line, 10));
  }

  /** The renderer that belongs to this session. */
  async renderers(): Promise<number[]> {
    return this.processes(/\btg serve\b/);
  }

  // ── Ending ───────────────────────────────────────────────────────────────────────────────

  /** Quits pi as a user would, and returns its exit code. */
  async quit(): Promise<number> {
    await this.enter("/quit");
    return this.ended();
  }

  async ended(): Promise<number> {
    const file = join(this.home, "exit");
    return Number(await until("pi to exit", () => existsSync(file) && readFile(file, "utf8")));
  }

  /** Keeps what helps to find out why a test failed. */
  async save(name: string): Promise<void> {
    const folder = join(OUT, name.replace(/[^\w.-]+/g, "-"));
    await mkdir(folder, { recursive: true });
    const keep = (file: string, data: string | Promise<string>) =>
      Promise.resolve(data)
        .then((text) => writeFile(join(folder, file), text))
        .catch(() => {});
    await Shot.save(this.#env, join(folder, "screen.png")).catch(() => {});
    await keep("model.json", JSON.stringify(this.model.requests, undefined, 2));
    await keep("text.txt", this.text());
    await keep("terminal.log", Buffer.concat(this.#log).toString());
    for (const file of ["pi.err", "pi.sh", "agent/tgk.json"]) {
      await keep(file.replaceAll("/", "-"), readFile(join(this.home, file), "utf8"));
    }
  }

  /** Stops everything. The folders stay for `after`; the container takes them with it. */
  async stop(): Promise<void> {
    await this.model.stop();
    for (const child of this.#children.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) continue;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const signal = (name: NodeJS.Signals) => {
        try {
          process.kill(child === this.#terminal ? -child.pid! : child.pid!, name);
        } catch {}
      };
      signal("SIGTERM");
      if ((await Promise.race([exited, sleep(2000, "slow")])) === "slow") signal("SIGKILL");
    }
    if (this.options.via === "tmux") {
      await exec("tmux", ["-S", join(this.home, "tmux"), "kill-server"]).catch(() => {});
    }
    // Terminals start pi apart from themselves, so it can outlive them.
    for (const pid of await processesOf(this.home)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}

/** Every process that has this folder as its HOME or in its command line: pi, the renderer and its browsers. */
export async function processesOf(home: string): Promise<number[]> {
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name)).map(Number);
  const read = (pid: number, file: string) =>
    readFile(`/proc/${pid}/${file}`, "utf8").catch(() => "");
  const mine = await Promise.all(
    pids.map(
      async (pid) =>
        (await read(pid, "environ")).split("\0").includes(`HOME=${home}`) ||
        (await read(pid, "cmdline")).includes(home),
    ),
  );
  return pids.filter((_, index) => mine[index]);
}

function terminalCommand(
  terminal: Terminal,
  home: string,
  inside: string[],
  background: string,
): string[] {
  switch (terminal) {
    case "ghostty":
      // prettier-ignore
      return ["dbus-run-session", "--", "ghostty", "--gtk-single-instance=false", "--window-decoration=none",
        "--window-width=120", "--window-height=40", "--confirm-close-surface=false", `--background=${background}`,
        // It takes clicks while it tells the new size.
        "--resize-overlay=never", "--quit-after-last-window-closed=true", "-e", ...inside];
    case "kitty":
      // prettier-ignore
      return ["kitty", "--config", "NONE", "-o", "remember_window_size=no", "-o", "initial_window_width=1200",
        "-o", "initial_window_height=840", "-o", "confirm_os_window_close=0", "-o", "allow_remote_control=yes",
        "-o", `background=${background}`, "-o", "hide_window_decorations=yes", "-o", "update_check_interval=0",
        "--listen-on", `unix:${join(home, "kitty")}`, ...inside];
    case "wezterm":
      // prettier-ignore
      return ["wezterm", "-n", "--config", "front_end='Software'", "--config", "initial_cols=120",
        "--config", "initial_rows=40", "--config", "enable_wayland=false", "--config", "check_for_updates=false",
        "--config", "window_close_confirmation='NeverPrompt'", "--config", "enable_tab_bar=false",
        "start", "--always-new-process", "--", ...inside];
    case "xterm":
      return [
        "xterm",
        "-fa",
        "DejaVu Sans Mono",
        "-fs",
        "11",
        "-geometry",
        "120x40",
        // So that a test can read what is selected.
        "-xrm",
        "XTerm*selectToClipboard: true",
        "-e",
        ...inside,
      ];
  }
}

export type Point = { x: number; y: number };
/** Where a color is. `x` and `y` are the middle, so that a box can be clicked. */
export type Box = Point & {
  left: number;
  top: number;
  width: number;
  height: number;
  /** How many pixels have the color. */
  count: number;
};
type Found<T> = Exclude<Awaited<T>, undefined | null | false | "">;

/** Asks again until the answer isn't empty or false. */
export async function until<T>(
  what: string | (() => string),
  check: () => T,
  timeout = WAIT_MS,
): Promise<Found<T>> {
  const end = Date.now() + timeout;
  for (;;) {
    const answer = await check();
    if (answer !== undefined && answer !== null && answer !== false && answer !== "") {
      return answer as Found<T>;
    }
    if (Date.now() > end) {
      throw new Error(`Waited ${timeout / 1000}s for ${typeof what === "string" ? what : what()}`);
    }
    await sleep(100);
  }
}

/** A chart of solid bars without an entry animation, so that the picture is final at once. */
export const bars = (color: string, data: number[], more: object = {}) => ({
  animation: false,
  xAxis: { type: "category", data: data.map((_, index) => `b${index}`) },
  yAxis: { max: 100 },
  series: [{ type: "bar", data, itemStyle: { color }, emphasis: { disabled: true } }],
  ...more,
});

type Page = string | ((url: URL, response: ServerResponse) => void);

/** Serves pages on localhost until the test ends. */
export class Site {
  readonly url: string;
  readonly visits: string[];
  readonly #server: Server;

  private constructor(server: Server, visits: string[]) {
    this.#server = server;
    this.visits = visits;
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  static async start(pages: Record<string, Page>): Promise<Site> {
    const visits: string[] = [];
    const server = createServer((request, response) => {
      const url = new URL(request.url!, "http://localhost");
      const page = pages[url.pathname];
      if (page === undefined) {
        response.writeHead(404).end();
        return;
      }
      visits.push(request.url!);
      if (typeof page === "function") page(url, response);
      else response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return new Site(server, visits);
  }

  stop(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }
}

export const test = base.extend<{
  launch: (options?: Options) => Promise<Session>;
  site: (pages: Record<string, Page>) => Promise<Site>;
}>({
  launch: async ({ task }, use) => {
    const sessions: Array<Promise<Session>> = [];
    const name = (number: number) => `${task.fullTestName.slice(0, 150)}-${number}`;
    await use((options = {}) => {
      // Kept before it has started, as the test can end before that.
      const session = Session.start(options, name(sessions.length + 1));
      sessions.push(session);
      return session;
    });
    const started = (await Promise.allSettled(sessions)).map((session) =>
      session.status === "fulfilled" ? session.value : undefined,
    );
    try {
      if (task.result?.state === "fail") {
        // Before any of them stops, as they can share a folder.
        for (const [index, session] of started.entries()) await session?.save(name(index + 1));
      }
    } finally {
      for (const session of started) await session?.stop();
    }
  },
  // oxlint-disable-next-line no-empty-pattern -- Vitest insists on a pattern here.
  site: async ({}, use) => {
    const sites: Site[] = [];
    await use(async (pages) => {
      const site = await Site.start(pages);
      sites.push(site);
      return site;
    });
    for (const site of sites) site.stop();
  },
});

/** What tgk leaves in shared memory. Other sessions' frames are here too, so ask only when running alone. */
export async function sharedFrames(): Promise<string[]> {
  return (await readdir("/dev/shm")).filter((name) => name.startsWith("tgk"));
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function quote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}
