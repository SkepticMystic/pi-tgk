// Tracks every view: opens it in the renderer, sizes it, moves its frames to the terminal, and
// freezes the ones nobody is using.
//
// A view has one renderer instance that moves between the transcript and full screen, so scrolling
// and zooming carry over. It has a terminal image for each place, so the transcript still has its
// picture when the full-screen view closes.

import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileOf, fileVersion, versionOf } from "./files.ts";
import { type Cells, newImageId, type Pixels } from "./kitty.ts";
import { Renderer, type RendererEvent } from "./renderer.ts";
import type { Screen } from "./screen.ts";
import {
  ACTION,
  inlineCells,
  isPage,
  keepsOwnSize,
  type Wanted,
  withBodyColor,
  withClicks,
} from "./specs.ts";

export type Place = "inline" | "full";
/**
 * `still` keeps its last picture; `asleep` came from an earlier session and hasn't run in this one. `closed` is for
 * good: only the title line is left, because the transcript would otherwise make the view again.
 */
export type Status = "asleep" | "loading" | "live" | "still" | "failed" | "closed";
export type Dialog = { kind: "alert" | "confirm" | "prompt"; message: string; answer: string };
export type MenuItem = { id: number; label: string; selected: boolean; enabled: boolean };
export type Outcome = { ready: boolean; failed?: string; errors: string[] };

type Activity = "focused" | "visible" | "background";

/** What has arrived from a view since it opened or changed. */
type Progress = {
  since: number;
  /** What arrives before this may still be about the view as it was. */
  from: number;
  loaded?: boolean;
  painted?: boolean;
  /** It's a chart that was up already, so its next frame shows the change. */
  updated?: boolean;
  /** Its page has been given a last moment to stop moving. */
  waiting?: boolean;
};

export type View = Wanted & {
  id: string;
  status: Status;
  failure?: string;
  place: Place;
  images: Record<Place, number>;
  cells: Partial<Record<Place, Cells>>;
  /** The size last requested, and for which place. */
  sent?: Cells & { place: Place };
  /** The transcript width the inline size was worked out for. */
  inlineWidth?: number;
  /** Resizes the inline picture once its width stops changing. */
  resizing?: NodeJS.Timeout;
  open: boolean;
  /** Nothing in it moves any more. Some pages never get there. */
  settled: boolean;
  /** It shows what it was last asked to, though it may still be moving. Tool calls wait for this. */
  ready: boolean;
  progress: Progress;
  page: {
    title?: string;
    url?: string;
    loading?: boolean;
    back?: boolean;
    forward?: boolean;
    zoom?: number;
  };
  /** An image's own size, and the size it has full screen. */
  natural?: { width: number; height: number };
  shown?: { width: number; height: number };
  /** Whether the inline picture is smaller than the image. Unknown until the renderer has laid it out. */
  shrunk?: boolean;
  hover?: string;
  dialog?: Dialog;
  menu?: MenuItem[];
  errors: string[];
  errorCount: number;
  /** How many errors came from what the view shows now. */
  problems: number;
  /** `problems` when the view was last ready or settled. */
  settledProblems: number;
  usedAt: number;
  /** When the inline picture was last on the screen, and whether it is now. Undefined if pi can't say. */
  seenAt: number;
  onScreen?: boolean;
  /** It has just been opened, so until its first layout, events are still about what it showed before. */
  opening?: boolean;
  /** What the renderer was last told about how closely the view is being watched. */
  activity?: Activity;
  /** The terminal surface that has the inline picture. */
  drawnOn?: string;
  /** Frames were held back while nobody could see the view, so the terminal's picture may be out of date. */
  behind?: boolean;
  /** Settles when the terminal has read the latest frame. */
  reading?: Promise<boolean>;
  /** Counts pictures saved to disk, so a still copy knows when to reload. */
  posters: number;
  /** The card's title, fixed once the view is ready. */
  caption?: string;
  waiters: Set<() => void>;
  /** Tool calls working on this view, which must not be frozen under them. */
  busy: number;
  /** Changes made since it was shown, and the renderer process that knows about them. */
  updates: Array<Record<string, unknown>>;
  generation?: number;
  /** The renderer's own record of the changes includes some that failed. */
  tainted?: boolean;
  /** Whether it shows its file again when that changes, if no newer view has the same file. */
  follows?: boolean;
  /** Counts up with each view that starts to follow its file, which tells the newest. 0 if it never has. */
  followed: number;
  /** The version of its file it has. */
  fileVersion?: string;
  /** When a change to its file was first noticed, while that may still be going on. */
  changing?: number;
  /** Settles when the inline picture is up to date again after full screen. */
  redrawing?: PromiseWithResolvers<void>;
  /** The errors the model has heard of. Undefined if the view isn't the model's, so it needn't hear of any. */
  told?: Set<string>;
};

const RESIZE_MS = 250;
const RETRY_MS = 100;
const SWEEP_MS = 30_000;
const TRACK_MS = 250;
const FOLLOW_MS = 500;
/** How long a file must be left alone before it's read, and how long to wait for that. */
const QUIET_MS = 100;
const CHANGING_MS = 2000;
/** How long a view must be out of sight before it slows down, so that it can load and be scrolled past. */
const HIDDEN_MS = 1000;
const SETTLE_MS = 8000;
/** How long a page may go on moving, once it's up, before tool calls stop waiting for it. */
const MOVING_MS = 1000;
/** How long after a change there can still be news of what was moving before. */
const CHANGE_MS = 50;
/** How long to wait for the inline picture after full screen. */
const REDRAW_MS = 2000;
const MAX_ERRORS = 12;
/** A view that keeps finding new ways to fail has made its point. */
const MAX_TOLD = 20;
const MAX_ACTION = 16 * 1024;
/** Cards don't count further than this, so a page that fails on every frame doesn't keep redrawing them. */
export const MAX_COUNTED = 99;
const PNG_LIMIT = 2 * 1024 * 1024;
// The transcript card is indented by one column on each side.
export const CARD_MARGIN = 1;

export type ViewsOptions = {
  screen: Screen;
  locate: (signal: AbortSignal) => Promise<string>;
  cacheDirectory: string;
  liveViews: number;
  idleMinutes: number;
  theme: () => { scheme: "dark" | "light" | null; background: string | null; motion: boolean };
  copy: (text: string) => void;
};

export class Views {
  readonly #options: ViewsOptions;
  readonly #screen: Screen;
  readonly renderer: Renderer;
  readonly #views = new Map<string, View>();
  /** The ids of closed views, including those from an earlier session that haven't been drawn in this one. */
  readonly #closed = new Set<string>();
  readonly #snapshots = new Map<number, (png: string | undefined) => void>();
  /** The view that is full screen. It covers all the others. */
  #full: View | undefined;
  #nextSnapshot = 1;
  #lastFollowed = 0;
  #sweeper: NodeJS.Timeout | undefined;
  #tracker: NodeJS.Timeout | undefined;
  #follower: NodeJS.Timeout | undefined;
  /** The files are being looked at, which can take long on a network drive. */
  #following = false;
  #cell = { width: 16, height: 34 };
  /** Why the browser engine is unavailable, without which nothing can be shown. Undefined when nothing is wrong. */
  engineProblem: string | undefined;
  /** Called when something about a view may look different. */
  onChange: (view: View) => void = () => {};
  /** Called when a full-screen view reports something the user did. The view chooses what `data` is. */
  onAction: (view: View, data: unknown) => void = () => {};

  constructor(options: ViewsOptions) {
    this.#options = options;
    this.#screen = options.screen;
    this.renderer = new Renderer({
      locate: options.locate,
      cacheDirectory: options.cacheDirectory,
      onReady: (hello) => {
        this.#setCell(hello.cell);
        this.sendTheme();
        if (this.#screen.graphics.mode !== "shm") {
          this.renderer.send({ op: "frames", as: "png", limit: PNG_LIMIT });
        }
      },
      onEvent: (event) => this.#onEvent(event),
      onDown: (why) => this.#onDown(why),
    });
  }

  // ── Creating and finding views ─────────────────────────────────────────────────────────────

  /** Runs `work` with a new view kept live. If that fails, drops the view, so that commands don't offer it. */
  async create<T>(wanted: Wanted, work: (view: View) => Promise<T>): Promise<T> {
    const view = this.#add(`v${randomUUID().replaceAll("-", "").slice(0, 10)}`, wanted, "loading");
    try {
      return await this.using(view, () => work(view));
    } catch (error) {
      this.#forget(view);
      throw error;
    }
  }

  /** Registers a view saved in the session. It shows its last picture and runs only when asked to. */
  restore(id: string, wanted: Wanted, cells: Cells | undefined): View {
    const known = this.#views.get(id);
    if (known !== undefined) {
      return known;
    }
    const closed = this.#closed.has(id);
    const view = this.#add(id, wanted, closed ? "closed" : "asleep");
    view.cells.inline = closed ? undefined : cells;
    return view;
  }

  #add(id: string, wanted: Wanted, status: Status): View {
    const taken = (image: number) =>
      [...this.#views.values()].some(
        (view) => view.images.inline === image || view.images.full === image,
      );
    const inline = newImageId(taken);
    const view: View = {
      ...wanted,
      id,
      status,
      place: "inline",
      images: { inline, full: newImageId((image) => image === inline || taken(image)) },
      cells: {},
      open: false,
      settled: false,
      ready: false,
      progress: { since: 0, from: 0 },
      page: {},
      errors: [],
      errorCount: 0,
      problems: 0,
      settledProblems: 0,
      usedAt: Date.now(),
      seenAt: Date.now(),
      posters: 0,
      followed: 0,
      busy: 0,
      updates: [],
      waiters: new Set(),
    };
    this.#views.set(id, view);
    return view;
  }

  #forget(view: View): void {
    if (view.place === "full") {
      return;
    }
    this.renderer.send({ op: "close", view: view.id });
    view.open = false;
    clearTimeout(view.resizing);
    this.#views.delete(view.id);
    wake(view);
  }

  /** Ends a view and removes its picture. It must not be full screen. */
  close(id: string): void {
    this.#closed.add(id);
    const view = this.#views.get(id);
    if (view === undefined || view.status === "closed") {
      return;
    }
    this.renderer.send({ op: "close", view: id });
    clearTimeout(view.resizing);
    this.#screen.remove(view.images.inline);
    view.open = view.follows = false;
    // An earlier view of the same file takes over.
    view.followed = 0;
    view.status = "closed";
    view.failure = undefined;
    view.behind = false;
    view.cells = {};
    view.updates = [];
    wake(view);
    this.#changed(view);
  }

  get(id: string): View | undefined {
    return this.#views.get(id);
  }

  /** The views that aren't closed, most recently used first. */
  list(): View[] {
    return [...this.#views.values()]
      .filter((view) => view.status !== "closed")
      .reverse()
      .sort((a, b) => b.usedAt - a.usedAt);
  }

  // ── Running views ──────────────────────────────────────────────────────────────────────────

  /** Runs `work` with the view kept live, then applies the limit on live views. */
  async using<T>(view: View, work: () => Promise<T>): Promise<T> {
    view.busy += 1;
    try {
      return await work();
    } finally {
      view.busy -= 1;
      this.#limitLive();
    }
  }

  /**
   * Starts the renderer if needed and opens the view in it. Aborting `signal` stops waiting but lets
   * a download finish, so the next attempt has it.
   */
  async run(view: View, signal?: AbortSignal): Promise<void> {
    await this.#startFor(view, signal);
    if (view.open) {
      return;
    }
    view.status = "loading";
    view.onScreen = undefined;
    this.#open(
      view,
      view.place === "full" && view.cells.full !== undefined
        ? view.cells.full
        : this.#wantInline(view),
    );
  }

  /** Starts the renderer if needed, for a view that is about to be used. */
  async #startFor(view: View, signal?: AbortSignal): Promise<void> {
    await unlessAborted(this.renderer.start(), signal);
    if (view.status === "closed") {
      throw new Error("It was closed.");
    }
    view.usedAt = view.seenAt = Date.now();
  }

  /** Opens a view in the renderer, which must be running. One that is open already starts again. */
  #open(view: View, { cols, rows }: Cells): void {
    const cells = { cols, rows };
    view.open = view.opening = true;
    if (view.status === "failed") {
      view.status = "loading";
    }
    view.failure = undefined;
    view.hover = view.dialog = view.menu = undefined;
    view.problems = 0;
    view.behind = false;
    this.#unsettle(view);
    view.errors = [];
    view.drawnOn = this.#screen.surface;
    view.sent = { ...cells, place: view.place };
    if (view.tainted && view.generation === this.renderer.generation) {
      // Closing makes the renderer forget its changes; the good ones are sent again below.
      this.renderer.send({ op: "close", view: view.id });
      view.generation = undefined;
    }
    view.tainted = false;
    view.activity = this.#activity(view);
    // Before the renderer reads the file, so that a change in between is noticed.
    this.#follow(view);
    this.renderer.send({
      op: "open",
      view: view.id,
      spec: withBodyColor(withClicks(view.spec)),
      ...cells,
      activity: view.activity,
    });
    // The renderer remembers updates when a view reopens, but a new process has never seen them.
    if (view.generation !== this.renderer.generation) {
      for (const update of view.updates) {
        this.renderer.send({ op: "update", view: view.id, update });
      }
    }
    view.generation = this.renderer.generation;
    this.#limitLive();
    this.#sweeper ??= setInterval(() => this.sweep(), SWEEP_MS).unref();
    this.#tracker ??= setInterval(() => this.track(), TRACK_MS).unref();
    this.#follower ??= setInterval(() => void this.#followOnce(), FOLLOW_MS).unref();
    this.#screen.redraw();
  }

  /** Shows something else in a view's place, with its height and zoom. If that fails, what it showed before comes back. */
  async replace(view: View, wanted: Wanted, signal?: AbortSignal): Promise<Outcome> {
    const { kind, spec, title, height, updates, told } = view;
    // The renderer forgets a chart's updates once something else has its place, so they have to be sent again.
    const before = { kind, spec, title, height, updates, told, generation: undefined };
    const zoom = isPage(kind) ? (view.page.zoom ?? spec.zoom) : undefined;
    await this.#become(
      view,
      {
        ...wanted,
        spec: isPage(wanted.kind) ? { ...wanted.spec, zoom } : wanted.spec,
        title: wanted.title ?? title,
        height,
        updates: [],
        told: told && new Set(),
      },
      signal,
    );
    const outcome = await this.settle(view, signal);
    if (outcome.failed !== undefined && view.status !== "closed") {
      await this.#become(view, before).catch((error: Error) => this.fail(view, error));
    }
    return outcome;
  }

  async #become(
    view: View,
    content: Wanted & Pick<View, "updates" | "told" | "generation">,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#startFor(view, signal);
    Object.assign(view, {
      ...content,
      page: {},
      natural: undefined,
      shown: undefined,
      shrunk: undefined,
      caption: undefined,
    });
    this.#open(view, this.#asked(view));
  }

  // ── Files ──────────────────────────────────────────────────────────────────────────────────

  /** Makes a view show its file again when that changes, instead of any earlier view of the same file. */
  #follow(view: View): void {
    view.follows = fileOf(view.spec) !== undefined;
    view.followed = ++this.#lastFollowed;
    this.#noteVersion(view);
  }

  /** Notes that a view is about to read its file, so that only later changes count. */
  #noteVersion(view: View): void {
    view.fileVersion = fileVersion(view.spec);
    view.changing = undefined;
  }

  /** Whether a view follows its file and is the newest one of it. A newer one that was stopped still counts. */
  #isFollowing(view: View): boolean {
    if (view.follows !== true) {
      return false;
    }
    const file = fileOf(view.spec);
    return ![...this.#views.values()].some(
      (other) => other.followed > view.followed && fileOf(other.spec) === file,
    );
  }

  /** Follows files, unless that is still going on. */
  async #followOnce(): Promise<void> {
    if (this.#following) {
      return;
    }
    this.#following = true;
    try {
      await this.followFiles();
    } finally {
      this.#following = false;
    }
  }

  /**
   * Looks for changes to the files that views show. Asking is enough, and works on every file system. It asks for one
   * at a time: a drive that doesn't answer holds up a thread for each, and Node has only four for all of pi.
   */
  async followFiles(now = Date.now()): Promise<void> {
    for (const view of this.#views.values()) {
      if (view.busy === 0) {
        await this.refresh(view, now);
      }
    }
  }

  /**
   * Shows what a view's file holds now, and returns whether that is something new. With `now`, a file that
   * somebody may still be writing is left for the next time.
   */
  async refresh(view: View, now?: number): Promise<boolean> {
    const file = fileOf(view.spec);
    if (file === undefined || !this.#isFollowing(view)) {
      return false;
    }
    const was = view.fileVersion;
    const info = await stat(file).catch(() => undefined);
    if (view.fileVersion !== was || !this.#isFollowing(view)) {
      return false;
    }
    if (info === undefined || versionOf(info) === was) {
      // A file that is gone leaves its last picture.
      view.changing = undefined;
      return false;
    }
    if (now !== undefined) {
      view.changing ??= now;
      if (now - info.mtimeMs < QUIET_MS && now - view.changing < CHANGING_MS) {
        return false;
      }
    }
    view.fileVersion = versionOf(info);
    view.changing = undefined;
    return this.#reload(view);
  }

  async #reload(view: View): Promise<boolean> {
    const { spec } = view;
    if (isPage(view.kind)) {
      // The user may have followed a link to somewhere else.
      if (fileOf({ url: view.page.url ?? spec.url }) !== fileOf(spec)) {
        return false;
      }
      if (view.open) {
        this.#alter(view, () => this.#send(view, { op: "reload" }));
        return true;
      }
    }
    try {
      await this.renderer.start();
    } catch {
      // The last picture stays. Opening the view says what's wrong.
      return false;
    }
    if (!this.#isFollowing(view) || view.spec !== spec) {
      return false;
    }
    view.told?.clear();
    if (!view.open) {
      // Otherwise it would be the first to stop again.
      view.usedAt = Date.now();
    }
    this.#open(view, this.#asked(view));
    return true;
  }

  /** Counts something that went wrong in a view, and returns whether its card has to say so. */
  #problem(view: View, message: string): boolean {
    view.errorCount += 1;
    view.problems += 1;
    view.errors = [...view.errors, message.slice(0, 2000)].slice(-MAX_ERRORS);
    return view.place === "full" || view.problems <= MAX_COUNTED + 1;
  }

  /** Passes on what a view says the user did. Only one in full screen gets any input, so others make it up. */
  #action(view: View, message: string): void {
    if (view.place !== "full" || !message.startsWith(ACTION) || message.length > MAX_ACTION) {
      return;
    }
    let data: unknown;
    try {
      data = JSON.parse(message.slice(ACTION.length));
    } catch {
      return;
    }
    this.onAction(view, data);
  }

  /** Passes on something the user or the model did. */
  input(view: View, request: Record<string, unknown>): void {
    view.usedAt = Date.now();
    this.#send(view, request);
  }

  #send(view: View, request: Record<string, unknown>): void {
    if (view.open) {
      this.renderer.send({ ...request, view: view.id });
    }
  }

  /** Runs `make`, which changes what a view shows. From then on, errors the model has heard of are news again. */
  #alter(view: View, make: () => void): void {
    view.told?.clear();
    this.#unsettle(view, view.settled ? 0 : CHANGE_MS);
    make();
    this.#letThrough(view);
  }

  /**
   * Runs `make`, which changes the view with updateChart(), reload() or navigate(), and waits for the result. The
   * outcome has only the errors it caused.
   */
  async change(view: View, make: () => void, signal?: AbortSignal): Promise<Outcome> {
    const { errorCount } = view;
    const updates = view.updates.length;
    this.#alter(view, make);
    const outcome = await this.settle(view, signal);
    if (outcome.failed !== undefined && view.updates.length > updates) {
      // Forget what failed, so a second try doesn't apply it twice.
      view.updates.length = updates;
      view.tainted = true;
    }
    return { ...outcome, errors: errorsSince(view, errorCount) };
  }

  /** Changes a chart, and remembers the change in case the renderer restarts. */
  updateChart(view: View, update: Record<string, unknown>): void {
    view.updates.push(update);
    view.progress.updated = true;
    view.problems = 0;
    this.input(view, { op: "update", update });
  }

  reload(view: View): void {
    this.#follow(view);
    this.input(view, { op: "reload" });
  }

  /** Reloads a page for the user. If a newer view follows the same file, it goes on doing that. */
  reloadForUser(view: View): void {
    this.#noteVersion(view);
    this.input(view, { op: "reload" });
  }

  /** Sends a page to another address, and remembers it for when the view runs again. */
  navigate(view: View, url: string): void {
    this.input(view, { op: "navigate", url });
    // An HTML document becomes a page here, or it would come back when the view runs again.
    view.kind = "page";
    view.spec = { url, zoom: view.spec.zoom };
    view.caption = undefined;
    this.#follow(view);
  }

  /** Waits for the inline picture of a view that has just left full screen. Until then, only an old one exists. */
  async redrawn(view: View): Promise<void> {
    if (view.open && view.redrawing !== undefined) {
      await Promise.race([view.redrawing.promise, sleep(REDRAW_MS, undefined, { ref: false })]);
    }
  }

  /** Stops a view and keeps its last picture, whatever happens to its file. */
  freeze(view: View): void {
    view.follows = false;
    this.#rest(view);
  }

  /** Stops a view until it's needed again, which it is when its file changes. */
  #rest(view: View): void {
    if (view.open) {
      // It takes back a frame that hasn't been read, and the terminal would be left without a picture.
      if (view.reading === undefined) {
        this.renderer.send({ op: "freeze", view: view.id });
      } else {
        void view.reading.then(() => {
          if (!view.open) {
            this.renderer.send({ op: "freeze", view: view.id });
          }
        });
      }
      view.open = false;
      view.status = "still";
      wake(view);
      this.#changed(view);
    }
  }

  fail(view: View, error: Error): void {
    if (view.status === "closed") {
      return;
    }
    view.status = "failed";
    view.failure = error.message;
    this.#problem(view, error.message);
    this.#changed(view);
  }

  /** Cards draw themselves again when pi does; anything else that shows the view has to be told. */
  #changed(view: View): void {
    this.onChange(view);
    this.#screen.redraw();
  }

  #unsettle(view: View, stale = 0): void {
    const since = Date.now();
    view.settled = view.ready = false;
    view.progress = { since, from: since + stale };
  }

  /**
   * Notes that a view has loaded or painted, and whether that makes it ready. A chart that opens says so itself
   * instead, and a page is ready sooner if it settles.
   */
  #arrived(view: View, what: "loaded" | "painted"): void {
    const { progress } = view;
    progress[what] = true;
    if (view.ready || !view.open || !progress.painted) {
      return;
    }
    if (view.kind === "chart" ? progress.updated : view.kind === "svg" && progress.loaded) {
      this.#ready(view);
    } else if (isPage(view.kind) && progress.loaded && !progress.waiting) {
      progress.waiting = true;
      setTimeout(() => {
        if (view.open && !view.ready && view.progress === progress) {
          this.#ready(view);
        }
      }, MOVING_MS).unref();
    }
  }

  #ready(view: View): void {
    view.ready = true;
    // Counted now, while the card is still on the screen: the model carries on from here.
    view.settledProblems = view.problems;
    wake(view);
    this.#changed(view);
  }

  /** Waits for the view to be ready, fail, time out, or be cancelled. */
  settle(view: View, signal?: AbortSignal): Promise<Outcome> {
    const outcome = (): Outcome => ({
      ready: view.ready,
      failed: view.status === "closed" ? "It was closed." : view.failure,
      errors: [...view.errors],
    });
    if (view.ready || !view.open || signal?.aborted) {
      return Promise.resolve(outcome());
    }
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        view.waiters.delete(finish);
        resolve(outcome());
      };
      const timer = setTimeout(finish, SETTLE_MS);
      signal?.addEventListener("abort", finish);
      view.waiters.add(finish);
    });
  }

  /** A PNG of the view as base64, or undefined if there is nothing to capture. */
  snapshot(
    view: View,
    width: number,
    ms: number,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (!view.open || signal?.aborted) {
      return Promise.resolve(undefined);
    }
    const request = this.#nextSnapshot++;
    return new Promise((resolve) => {
      const finish = (png: string | undefined) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        this.#snapshots.delete(request);
        resolve(png);
      };
      const cancel = () => finish(undefined);
      const timer = setTimeout(cancel, ms);
      signal?.addEventListener("abort", cancel);
      this.#snapshots.set(request, finish);
      this.renderer.send({ op: "snapshot", view: view.id, request, width });
    });
  }

  sendTheme(): void {
    this.renderer.send({ op: "theme", ...this.#options.theme() });
  }

  /** Stops the renderer. Views keep their pictures and can run again later. */
  async stop(): Promise<void> {
    // Waits only while there are frames to be read. A view that opens in the meantime has to stop as well.
    for (let reading = this.#freezeAll(); reading.length > 0; reading = this.#freezeAll()) {
      await Promise.all(reading);
    }
    await this.renderer.stop();
    // Nothing tracks views any more, and by now the latest pictures of those out of sight are on disk.
    for (const view of this.#views.values()) {
      if (view.behind && !view.open) {
        view.behind = false;
        view.drawnOn = undefined;
      }
    }
    this.#screen.redraw();
  }

  /** Stops everything that runs, and returns the frames that the terminal still has to read. */
  #freezeAll(): Array<Promise<boolean>> {
    for (const view of this.#views.values()) {
      this.freeze(view);
      clearTimeout(view.resizing);
    }
    clearInterval(this.#sweeper);
    clearInterval(this.#tracker);
    clearInterval(this.#follower);
    this.#sweeper = this.#tracker = this.#follower = undefined;
    this.#dropSnapshots();
    return [...this.#views.values()].flatMap((view) => view.reading ?? []);
  }

  // ── Sizes and places ───────────────────────────────────────────────────────────────────────

  /** Called while the transcript draws a view, with the width its picture can have. */
  fitInline(view: View, width: number): void {
    if (view.inlineWidth === width) {
      return;
    }
    const first = view.inlineWidth === undefined;
    view.inlineWidth = width;
    if (!view.open || view.place !== "inline") {
      return;
    }
    // Dragging a window edge changes the width many times; only the last one matters.
    clearTimeout(view.resizing);
    view.resizing = setTimeout(
      () => {
        // It may have gone full screen in the meantime; coming back sizes it again.
        if (view.place === "inline") {
          this.#resize(view, this.#wantInline(view));
        }
      },
      first ? 0 : RESIZE_MS,
    );
  }

  #wantInline(view: View): Cells {
    const width = view.inlineWidth ?? this.#screen.cols - 2 * CARD_MARGIN;
    return inlineCells(view, Math.max(8, width), this.#screen.rows, this.#cell);
  }

  /** The room to ask for when a view opens again where it is. What an image takes up may be less. */
  #asked(view: View): Cells {
    return view.place === "full" && view.sent?.place === "full"
      ? view.sent
      : this.#wantInline(view);
  }

  /** Makes room for a view that is about to run, so that what's around it needn't move when it appears. */
  expect(view: View): void {
    view.status = "loading";
    if (!keepsOwnSize(view.kind)) {
      view.cells.inline = this.#wantInline(view);
    }
  }

  fitFull(view: View, cells: Cells): void {
    if (view.place === "full") {
      this.#resize(view, cells);
    }
  }

  #resize(view: View, cells: Cells): void {
    const { sent } = view;
    if (sent?.cols === cells.cols && sent.rows === cells.rows && sent.place === view.place) {
      return;
    }
    view.sent = { ...cells, place: view.place };
    this.#send(view, { op: "resize", ...cells });
  }

  async openFull(view: View, cells: Cells): Promise<void> {
    this.#full = view;
    view.place = "full";
    view.usedAt = Date.now();
    // Charts and pages fill the stage. For images and SVGs it's a limit, so one that is running has no size until
    // the renderer replies.
    view.cells.full = view.open && keepsOwnSize(view.kind) ? undefined : cells;
    view.shown = undefined;
    this.#updateOthers(view);
    if (view.open) {
      this.#resize(view, cells);
      this.#nudge(view);
      return;
    }
    try {
      await this.run(view);
    } catch (error) {
      this.fail(view, error as Error);
    }
  }

  closeFull(view: View): void {
    // A page waits for its dialog or menu to be answered, and its scripts stop until then.
    if (view.dialog !== undefined) {
      this.input(view, { op: "dialog", accept: false });
    }
    if (view.menu !== undefined) {
      this.input(view, { op: "menu" });
    }
    this.#full = undefined;
    view.place = "inline";
    view.usedAt = Date.now();
    view.cells.full = undefined;
    view.hover = view.dialog = view.menu = undefined;
    this.#screen.remove(view.images.full);
    if (view.open) {
      view.redrawing ??= Promise.withResolvers();
      this.#resize(view, this.#wantInline(view));
      this.#nudge(view);
    }
    this.#updateOthers(view);
  }

  /** Tells the other views that one has started or stopped covering them. */
  #updateOthers(view: View): void {
    for (const other of this.#views.values()) {
      if (other !== view) {
        this.#uncover(other);
      }
    }
  }

  /** Tells a view how closely it's being watched, and lets it send frames again once it can be seen. */
  #uncover(view: View): void {
    this.#tellActivity(view);
    if (view.behind && view.activity !== "background") {
      view.behind = false;
      this.#send(view, { op: "credit" });
      if (!view.open) {
        // It stopped while out of sight, so its latest picture is only on disk.
        view.drawnOn = undefined;
        this.#screen.redraw();
      }
    }
  }

  /** Lets a view whose frames are held back send the one that shows a change. If it never settles, nothing else does. */
  #letThrough(view: View): void {
    if (view.behind && view.open) {
      view.behind = false;
      this.#send(view, { op: "credit" });
    }
  }

  /** Views out of sight run slowly instead of stopping, so that their timers and feeds stay up to date. */
  #activity(view: View): Activity {
    if (view.place === "full") {
      return "focused";
    }
    // In regular mode, a picture that has left the screen may still be in view: the terminal does the scrolling.
    const scrolledAway = view.onScreen === false && this.#screen.surface === "fullscreen";
    return this.#full !== undefined || scrolledAway ? "background" : "visible";
  }

  #tellActivity(view: View): void {
    view.activity = this.#activity(view);
    this.#send(view, { op: "activity", activity: view.activity });
  }

  /** Notices which views have been scrolled into or out of sight. pi has no event for it. */
  track(now = Date.now()): void {
    const views = [...this.#views.values()].filter((view) => view.open || view.behind);
    // A full-screen view covers the transcript, which says nothing about where it's scrolled to.
    const shown = views.length > 0 && this.#full === undefined && this.#screen.imagesShown;
    if (!shown) {
      return;
    }
    for (const view of views) {
      if (shown.has(view.images.inline)) {
        view.onScreen = true;
        view.seenAt = now;
      } else if (now - view.seenAt >= HIDDEN_MS) {
        view.onScreen = false;
      }
      if (this.#activity(view) !== view.activity) {
        this.#uncover(view);
      }
    }
  }

  #nudge(view: View): void {
    this.#tellActivity(view);
    this.#send(view, { op: "refresh" });
    this.#send(view, { op: "credit" });
  }

  // ── Pictures ───────────────────────────────────────────────────────────────────────────────

  /**
   * Makes sure the terminal has the inline picture. Safe to call on every render: it does work only
   * the first time, and after pi switches between its regular and fullscreen modes.
   */
  ensureDrawn(view: View): void {
    const { surface } = this.#screen;
    const cells = view.cells.inline;
    const starting = view.status === "loading" && !view.open;
    if (surface === "" || view.drawnOn === surface || cells === undefined || starting) {
      return;
    }
    view.drawnOn = surface;
    if (view.open) {
      this.#nudge(view);
    } else {
      void this.#drawPoster(view, cells);
    }
  }

  async #drawPoster(view: View, cells: Cells): Promise<void> {
    const png = await this.poster(view);
    if (png === undefined) {
      // Pruned, or never written: show the card without an empty box.
      view.cells.inline = undefined;
      this.#changed(view);
    } else if (!view.open) {
      this.#screen.draw(view.images.inline, cells, { png });
    }
  }

  /** The size of a picture on disk that fits in the transcript, for a view whose size wasn't saved with the session. */
  posterCells(id: string, cols: number, height?: number): Cells | undefined {
    // Pictures from full screen are here too, and those are taller than this.
    const { rows } = inlineCells(
      { spec: {}, kind: "image", height },
      cols,
      this.#screen.rows,
      this.#cell,
    );
    let names: string[];
    try {
      names = readdirSync(this.#options.cacheDirectory);
    } catch {
      return undefined;
    }
    return names
      .filter((name) => name.startsWith(`${id}-`))
      .map((name) => /-(\d+)x(\d+)\.png$/.exec(name))
      .filter((match) => match !== null)
      .map((match) => ({ cols: Number(match[1]), rows: Number(match[2]) }))
      .filter((cells) => cells.cols <= cols && cells.rows <= rows)
      .sort((a, b) => b.cols - a.cols)[0];
  }

  /** The last picture the renderer saved to disk. */
  async poster(view: View): Promise<string | undefined> {
    const cells = view.cells.inline;
    if (cells === undefined) {
      return undefined;
    }
    const file = join(this.#options.cacheDirectory, `${view.id}-${cells.cols}x${cells.rows}.png`);
    return readFile(file, "base64").catch(() => undefined);
  }

  // ── Renderer events ────────────────────────────────────────────────────────────────────────

  #onEvent(event: RendererEvent): void {
    if (typeof event.view !== "string") {
      if (event.event === "cell") {
        this.#setCell(event.cell);
      } else if (event.event === "ladybird") {
        this.engineProblem = event.ok === true ? undefined : (text(event.message) ?? "");
      }
      return;
    }
    const view = this.#views.get(event.view);
    // Events sent before the renderer heard that a view closed must not revive it. Its frames still need a reply.
    if (view === undefined || (view.status === "closed" && event.event !== "frame")) {
      return;
    }
    if (view.opening && !["layout", "frame", "error", "snapshot"].includes(event.event)) {
      return;
    }
    switch (event.event) {
      case "layout": {
        view.opening = false;
        // A reply to an older size can arrive late; applying it would misplace the picture.
        const asked = event.asked as Cells | undefined;
        if (
          view.sent !== undefined &&
          asked?.cols === view.sent.cols &&
          asked.rows === view.sent.rows
        ) {
          view.cells[view.sent.place] = { cols: Number(event.cols), rows: Number(event.rows) };
          if (view.sent.place === "full") {
            view.shown = event.shown as View["shown"];
          } else {
            view.shrunk = event.shrunk as boolean | undefined;
          }
        }
        view.natural = (event.natural as View["natural"]) ?? view.natural;
        break;
      }
      case "frame":
        void this.#onFrame(view, event);
        return;
      case "loaded":
        view.status = "live";
        this.#arrived(view, "loaded");
        break;
      case "drawn":
        // A chart's first frame. The animation it enters with goes on for another second.
        this.#ready(view);
        return;
      case "settled":
        if (Date.now() < view.progress.from) {
          return;
        }
        view.settled = true;
        this.#ready(view);
        // It may have been spared until now.
        this.#limitLive();
        return;
      case "page":
        if (event.loading === true && !view.page.loading) {
          view.problems = 0;
          // Otherwise this is part of opening or changing it, and whoever did that knows what the model has heard.
          if (view.ready) {
            view.told?.clear();
          }
        } else if (event.loading === false) {
          this.#arrived(view, "loaded");
          if (view.ready) {
            // A page that reloads by itself doesn't settle again.
            view.settledProblems = view.problems;
          }
        }
        for (const key of ["title", "url", "loading", "back", "forward", "zoom"] as const) {
          if (event[key] !== undefined && event[key] !== null) {
            Object.assign(view.page, { [key]: event[key] });
          }
        }
        break;
      case "poster":
        view.posters += 1;
        break;
      case "hover":
        view.hover = text(event.link) ?? text(event.tooltip);
        break;
      case "notice":
        view.hover = text(event.text);
        break;
      case "console":
        if (event.level !== "error") {
          this.#action(view, String(event.text));
        } else if (this.#problem(view, String(event.text))) {
          break;
        }
        return;
      case "dialog":
        view.dialog = {
          kind: event.kind === "confirm" || event.kind === "prompt" ? event.kind : "alert",
          message: text(event.message) ?? "",
          answer: text(event.default) ?? "",
        };
        break;
      case "menu":
        view.menu = (event.items as MenuItem[] | undefined)?.filter((item) => item.enabled);
        break;
      case "clipboard":
        // Only the page the user is working in may set the clipboard.
        if (view.place === "full" && text(event.text)) {
          this.#options.copy(String(event.text));
        }
        return;
      case "snapshot":
        this.#snapshots.get(Number(event.request))?.(text(event.png));
        return;
      case "error":
        if (event.fatal === true) {
          view.failure = String(event.message);
          this.#problem(view, view.failure);
          view.status = "failed";
          view.open = false;
          // The renderer keeps a failed view's browser running until told otherwise.
          this.renderer.send({ op: "freeze", view: view.id });
          wake(view);
        }
        break;
      default:
        return;
    }
    this.#changed(view);
  }

  async #onFrame(view: View, event: RendererEvent): Promise<void> {
    const cells = { cols: Number(event.cols), rows: Number(event.rows) };
    const place = view.sent?.place ?? "inline";
    const expected = view.cells[place];
    const ack = (shown: boolean, credit: boolean) =>
      this.renderer.send({ op: "ack", view: view.id, frame: event.frame, shown, credit });
    if (view.opening) {
      ack(false, false);
      return;
    }
    const { progress } = view;
    const fresh = Date.now() >= progress.from;
    if (!this.#screen.canDraw) {
      if (fresh) {
        this.#arrived(view, "painted");
      }
      // One frame shows that a change is there; snapshots don't need more.
      view.behind = view.progress.painted === true;
      ack(true, !view.behind);
      return;
    }
    const fits =
      place === view.place && expected?.cols === cells.cols && expected.rows === cells.rows;
    const pixels: Pixels =
      typeof event.png === "string"
        ? { png: event.png }
        : {
            shm: String(event.shm),
            format: event.format === "rgba" ? "rgba" : "rgb",
            width: Number(event.width),
            height: Number(event.height),
          };
    if (!view.open || !fits || !this.#screen.draw(view.images[place], cells, pixels)) {
      // Refusing a frame makes the renderer free its shared memory. Ask again once sizes have settled.
      ack(false, false);
      setTimeout(() => this.#send(view, { op: "credit" }), RETRY_MS).unref();
      return;
    }
    // Until the terminal has read a frame in shared memory, it's the renderer that has to free it.
    const reading = this.#screen.caughtUp();
    view.reading = reading;
    const read = await reading;
    if (view.reading === reading) {
      view.reading = undefined;
    }
    if (fresh && view.progress === progress) {
      this.#arrived(view, "painted");
    }
    // Nobody can see this view, so once it has shown its last change, it waits with its next frame until
    // #uncover() or another change asks for it.
    view.behind = this.#activity(view) === "background" && view.progress.painted === true;
    ack(read, !view.behind);
    if (place === "inline") {
      view.redrawing?.resolve();
      view.redrawing = undefined;
    }
  }

  #onDown(why: string): void {
    for (const view of this.#views.values()) {
      if (view.open) {
        view.open = false;
        view.status = view.ready ? "still" : "failed";
        view.failure = view.ready ? undefined : why;
        if (view.failure !== undefined) {
          this.#problem(view, why);
        }
        view.dialog = view.menu = undefined;
        view.hover = why;
        this.onChange(view);
      }
      wake(view);
    }
    this.#dropSnapshots();
    this.#screen.redraw();
  }

  #dropSnapshots(): void {
    for (const finish of this.#snapshots.values()) {
      finish(undefined);
    }
  }

  #setCell(cell: unknown): void {
    const { width, height } = (cell ?? {}) as { width?: number; height?: number };
    if (width !== undefined && height !== undefined && width > 0 && height > 0) {
      this.#cell = { width, height };
    }
  }

  // ── Limits ─────────────────────────────────────────────────────────────────────────────────

  #limitLive(): void {
    // Images are decoded once and cost nothing to keep; everything else holds a browser process.
    const live = this.list().filter((view) => view.open && view.kind !== "image");
    // A chart frozen halfway through its entry animation would keep that picture. Some never stop moving.
    const entering = ({ kind, settled, progress }: View) =>
      kind === "chart" && !settled && Date.now() - progress.since < SETTLE_MS;
    const oldestFirst = live
      .reverse()
      .filter((view) => view.busy === 0 && view.place === "inline" && !entering(view))
      .sort((a, b) => Number(a.onScreen === true) - Number(b.onScreen === true));
    for (const view of oldestFirst.slice(0, Math.max(0, live.length - this.#options.liveViews))) {
      this.#rest(view);
    }
  }

  /** Freezes views nobody has touched or seen for a while. */
  sweep(now = Date.now()): void {
    const oldest = now - this.#options.idleMinutes * 60_000;
    for (const view of this.#views.values()) {
      // A dev server or a feed can change long after anyone touched it.
      const watching = view.kind === "page" || view.spec.feed !== undefined;
      if (
        view.open &&
        !watching &&
        view.busy === 0 &&
        view.place === "inline" &&
        view.onScreen !== true &&
        Math.max(view.usedAt, view.seenAt) < oldest
      ) {
        this.#rest(view);
      }
    }
  }
}

/** Settles with `work`, or rejects as soon as `signal` aborts. */
export function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) {
    return work;
  }
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("Cancelled."));
    if (signal.aborted) {
      abort();
    }
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** The errors a view has reported since it had counted `count`, as far as they're kept. */
export function errorsSince(view: View, count: number): string[] {
  const fresh = view.errorCount - count;
  return fresh > 0 ? view.errors.slice(-fresh) : [];
}

/** The errors in what a view shows now that the model hasn't heard of. From here on, it has. */
export function untold(view: View): string[] {
  const { told, problems, errors } = view;
  if (told === undefined || problems === 0 || told.size >= MAX_TOLD) {
    return [];
  }
  const fresh = [...new Set(errors.slice(-problems))].filter((error) => !told.has(error));
  tell(view);
  return fresh;
}

/** Notes that the model hears of every error so far. */
export function tell(view: View): void {
  view.told ??= new Set();
  for (const error of view.errors) {
    view.told.add(error);
  }
}

function wake(view: View): void {
  for (const waiter of view.waiters) {
    waiter();
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}
