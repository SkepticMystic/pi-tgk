// Runs `tg serve` and speaks its JSON-lines protocol. The child only renders: it never writes to the terminal.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";

const HELLO_MS = 8000;
const EXIT_MS = 2000;
const STDERR_KEPT = 600;
// glibc stops giving large buffers back once it has freed one, and tg makes a new one for every frame. With a
// fixed threshold it always gives them back. Other systems ignore this, and tg doesn't pass it on to the browser.
const MALLOC = { MALLOC_MMAP_THRESHOLD_: String(1024 * 1024) };
const PROTOCOL = { major: 1, minor: 3 };

/** Whether pi-tgk can use a `tg` that announces this protocol. */
export function speaksProtocol(protocol: unknown): boolean {
  const [major, minor] = String(protocol).split(".").map(Number);
  return major === PROTOCOL.major && (minor ?? 0) >= PROTOCOL.minor;
}

export type RendererEvent = { event: string; view?: string | null; [field: string]: unknown };

export type RendererHandlers = {
  /** Resolves the binary. Called on each start, so a failed install can be retried. `signal` fires on stop(). */
  locate: (signal: AbortSignal) => Promise<string>;
  cacheDirectory: string;
  /** Runs after the handshake and before start() resolves; use it to send settings. */
  onReady: (hello: RendererEvent) => void;
  onEvent: (event: RendererEvent) => void;
  /** The child ended without being asked to. */
  onDown: (why: string) => void;
};

export class Renderer {
  readonly #handlers: RendererHandlers;
  #child: ChildProcessWithoutNullStreams | undefined;
  #starting: { done: Promise<void>; cancel: AbortController } | undefined;
  version: string | undefined;
  /** Counts processes, so views can tell when the renderer has forgotten them. */
  generation = 0;

  constructor(handlers: RendererHandlers) {
    this.#handlers = handlers;
  }

  get running(): boolean {
    return this.#child !== undefined && this.#starting === undefined;
  }

  /** Starts the renderer if needed. Rejects with a message fit to show the user. */
  start(): Promise<void> {
    if (this.running) {
      return Promise.resolve();
    }
    if (this.#starting === undefined) {
      const cancel = new AbortController();
      const starting = { cancel, done: this.#start(cancel.signal) };
      this.#starting = starting;
      const finish = () => {
        if (this.#starting === starting) {
          this.#starting = undefined;
        }
      };
      starting.done.then(finish, finish);
    }
    return this.#starting.done;
  }

  /** Does nothing if the renderer isn't there to receive it. */
  send(request: Record<string, unknown>): void {
    const stdin = this.#child?.stdin;
    if (stdin?.writable) {
      stdin.write(`${JSON.stringify(request)}\n`);
    }
  }

  /** Resolves when the child is gone. Closing stdin is the documented way to stop it; the kill is a backstop. */
  stop(): Promise<void> {
    this.#starting?.cancel.abort();
    this.#starting = undefined;
    const child = this.#child;
    this.#child = undefined;
    return child === undefined ? Promise.resolve() : end(child);
  }

  async #start(signal: AbortSignal): Promise<void> {
    mkdirSync(this.#handlers.cacheDirectory, { recursive: true, mode: 0o700 });
    const tg = await this.#handlers.locate(signal);
    if (signal.aborted) {
      throw new Error("The renderer was stopped.");
    }
    // Not detached: tg reads the cell size from the controlling terminal. So it's also told when the terminal closes,
    // which would end it before it can free its shared memory. It ends when pi does anyway, as its input closes.
    const ignoringHangups = ["-c", 'trap "" HUP; exec "$0" "$@"', tg];
    const child = spawn(
      "/bin/sh",
      [...ignoringHangups, "serve", "--cache", this.#handlers.cacheDirectory],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...MALLOC, ...process.env },
      },
    );
    if (child.pid === undefined) {
      // When Node runs out of file descriptors, the child has no streams to listen to, only this error.
      const [error] = (await once(child, "error")) as [Error];
      throw new Error(`Couldn't start ${tg}: ${error.message}`);
    }
    this.#child = child;
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_KEPT);
    });
    // A write can race the child's exit; 'close' reports what happened.
    child.stdin.on("error", () => {});
    await new Promise<void>((resolve, reject) => {
      let ready = false;
      const fail = (message: string) => {
        clearTimeout(timer);
        if (this.#child === child) {
          this.#child = undefined;
        }
        void end(child);
        reject(new Error(message));
      };
      const timer = setTimeout(
        () => fail(`${tg} serve didn't respond within ${HELLO_MS / 1000} seconds.`),
        HELLO_MS,
      );
      child.on("error", (error) => fail(`Couldn't start ${tg}: ${error.message}`));
      child.on("close", (code, signal) => {
        const how = signal !== null ? `was terminated (${signal})` : `exited with code ${code}`;
        const said = stderr.trim().split("\n").slice(-3).join(" ");
        const why = `The tgk renderer ${how}${said === "" ? "." : `: ${said}`}`;
        if (!ready) {
          fail(why);
        } else if (this.#child === child) {
          this.#child = undefined;
          this.#handlers.onDown(why);
        }
      });
      readLines(child.stdout, (line) => {
        const event = parse(line);
        if (event === undefined || this.#child !== child) {
          return;
        }
        if (event.event !== "hello") {
          this.#handlers.onEvent(event);
          return;
        }
        if (!speaksProtocol(event.protocol)) {
          fail(
            `${tg} uses protocol ${String(event.protocol)}, but pi-tgk needs ${PROTOCOL.major}.${PROTOCOL.minor} or a later ${PROTOCOL.major}.x.`,
          );
          return;
        }
        clearTimeout(timer);
        ready = true;
        this.version = String(event.version);
        this.generation += 1;
        this.#handlers.onReady(event);
        resolve();
      });
    });
  }
}

function end(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  // Nothing here is unref'd: if Node stopped waiting, pi could exit partway through its own shutdown.
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), EXIT_MS);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.stdin.end();
  });
}

function parse(line: string): RendererEvent | undefined {
  try {
    const event = JSON.parse(line) as RendererEvent;
    return typeof event?.event === "string" ? event : undefined;
  } catch {
    return undefined;
  }
}

// Inline PNG frames can span many chunks, so pieces are joined once per line instead of re-scanned.
function readLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let pieces: string[] = [];
  stream.setEncoding("utf8").on("data", (text: string) => {
    let from = 0;
    for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", from)) {
      pieces.push(text.slice(from, at));
      const line = pieces.join("");
      pieces = [];
      from = at + 1;
      if (line.trim() !== "") {
        onLine(line);
      }
    }
    if (from < text.length) {
      pieces.push(text.slice(from));
    }
  });
}
