// The tools the model gets: tgk_show, tgk_update and tgk_close. Also what it hears between calls.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { prune } from "./install.ts";
import type { Cells } from "./kitty.ts";
import {
  isPage,
  isRemote,
  KIND_NAMES,
  keepsOwnSize,
  printable,
  rejectFunctionText,
  type ShowInput,
  type Wanted,
  wantedFrom,
} from "./specs.ts";
import { errorsSince, type Outcome, tell, untold, type View, type Views } from "./views.ts";

export const SHOW = "tgk_show";
export const UPDATE = "tgk_update";
export const CLOSE = "tgk_close";
/** Starts the list of errors in a result. The card for an update looks for it. */
export const ERRORS_REPORTED = "Errors reported";

// The renderer answers within 5 seconds even if a page never goes quiet.
const LOOK_MS = 6000;
const LOOK_WIDTH = 1280;
const LOOK_DAYS = 30;

/** Saved with the tool result, so a resumed session can show the picture again. */
export type Details = {
  view?: string;
  cells?: Cells;
  /** A PNG file for the model. Kept out of the result, which pi would draw under the live view. */
  look?: string;
  /** What the renderer is doing, while the tool runs. */
  progress?: string;
};

export const showParameters = Type.Object({
  chart: Type.Optional(
    Type.Union([Type.Object({}, { additionalProperties: true }), Type.String()], {
      description:
        "Apache ECharts option object, or JavaScript that assigns `option`. JSON can't hold functions: if you need a callback, pass the whole chart as JavaScript.",
    }),
  ),
  url: Type.Optional(
    Type.String({
      description: "Web page: https://…, http://localhost:3000, or a local .html file.",
    }),
  ),
  html: Type.Optional(
    Type.String({
      description:
        "Standalone HTML document with inline CSS/JS. Use var(--tgk-background) and var(--tgk-foreground) to match the terminal.",
    }),
  ),
  svg: Type.Optional(
    Type.String({ description: "SVG markup, shown at its natural size. Include a viewBox." }),
  ),
  image: Type.Optional(
    Type.String({ description: "Path to an image file (PNG, JPEG, GIF, WebP, AVIF, SVG, …)." }),
  ),
  title: Type.Optional(Type.String({ description: "Short caption." })),
  height: Type.Optional(
    Type.Integer({
      minimum: 2,
      maximum: 120,
      description: "Height in terminal rows. Omit to size automatically.",
    }),
  ),
  feed: Type.Optional(
    Type.String({
      description:
        'Charts only: newline-delimited JSON file to follow. Each line is merged into the option, or adds points with {"appendData": {"seriesIndex": 0, "data": [...]}}.',
    }),
  ),
  zoom: Type.Optional(
    Type.Number({ minimum: 0.3, maximum: 5, description: "Zoom for url and html." }),
  ),
  look: Type.Optional(
    Type.Boolean({ description: "Also return a PNG so you can check the result." }),
  ),
});

export const updateParameters = Type.Object({
  view: Type.String({ description: "View id returned by tgk_show." }),
  option: Type.Optional(
    Type.Object(
      {},
      { additionalProperties: true, description: "Charts: ECharts option to merge in." },
    ),
  ),
  append: Type.Optional(
    Type.Object(
      {},
      {
        additionalProperties: true,
        description: 'Charts: points to add, e.g. {"seriesIndex": 0, "data": [...]}.',
      },
    ),
  ),
  html: Type.Optional(Type.String({ description: "Show this HTML document instead." })),
  svg: Type.Optional(Type.String({ description: "Show this SVG instead." })),
  image: Type.Optional(Type.String({ description: "Show this image file instead." })),
  url: Type.Optional(Type.String({ description: "Pages: go to this URL." })),
  reload: Type.Optional(Type.Boolean({ description: "Pages: reload." })),
  look: Type.Optional(
    Type.Boolean({
      description: "Also return a PNG of the result. On its own, shows you the view as it is now.",
    }),
  ),
});

export const closeParameters = Type.Object({
  view: Type.String({ description: "View id returned by tgk_show." }),
  keep: Type.Optional(
    Type.Boolean({
      description:
        "Only stop it, and leave its last picture in the transcript. Default: remove it.",
    }),
  ),
});

export type Host = {
  views: Views;
  cacheDirectory: string;
  canDraw: () => boolean;
  confirm: "never" | "remote" | "always";
  /** The user said to stop asking. */
  approved: boolean;
  /** Called when they do. */
  onApproved: () => void;
  /** Waits until no view is full screen, and meanwhile shows the question there. */
  uncovered: (question: string, signal: AbortSignal | undefined) => Promise<void>;
  /** Leaves full screen if this view is there. */
  dismiss: (view: View) => void;
  /** Called when a view is closed, to remember it in the session. */
  onClosed: (view: View) => void;
  /** Listeners for install progress, one per waiting call. */
  progress: Set<(message: string) => void>;
};

type Result = AgentToolResult<Details>;
type OnUpdate = ((result: Result) => void) | undefined;

export async function show(
  host: Host,
  input: ShowInput,
  signal: AbortSignal | undefined,
  onUpdate: OnUpdate,
  ctx: ExtensionContext,
): Promise<Result> {
  const wanted = wantedFrom(input, ctx.cwd);
  await approve(host, wanted, signal, ctx);
  const { views } = host;
  return views.create(wanted, async (view) => {
    const report = (progress?: string) =>
      onUpdate?.({ content: [], details: { view: view.id, progress } });
    report();
    host.progress.add(report);
    try {
      await views.run(view, signal);
    } catch (error) {
      views.fail(view, error as Error);
      throw error;
    } finally {
      host.progress.delete(report);
    }
    report();
    const outcome = await views.settle(view, signal);
    return answer(host, view, outcome, input.look === true, signal, ctx, "Shown");
  });
}

export async function update(
  host: Host,
  input: Static<typeof updateParameters>,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
): Promise<Result> {
  const { views } = host;
  const view = find(host, input.view);
  const chart = input.option !== undefined || input.append !== undefined;
  const page = input.url !== undefined || input.reload === true;
  const { html, svg, image } = input;
  const other = html !== undefined || svg !== undefined || image !== undefined;
  if (!chart && !page && !other && input.look !== true) {
    throw new Error(
      "Nothing to update. Pass option or append for a chart, url or reload for a page, html, svg or image to show that instead, or look to see the view.",
    );
  }
  if (other) {
    if (chart || page) {
      throw new Error(
        "html, svg and image replace the whole view, so pass nothing else with them.",
      );
    }
    const wanted = wantedFrom({ html, svg, image }, ctx.cwd);
    await approve(host, wanted, signal, ctx);
    return views.using(view, async () => {
      const outcome = await views.replace(view, wanted, signal);
      if (outcome.failed !== undefined && view.status !== "closed") {
        throw new Error(
          `${failure(KIND_NAMES[wanted.kind], outcome)}\nThe view shows what it did before.`,
        );
      }
      return answer(host, view, outcome, input.look === true, signal, ctx, "Updated");
    });
  }
  if (chart && view.kind !== "chart") {
    throw new Error(
      `option and append only work on charts, and this view is ${KIND_NAMES[view.kind]}.`,
    );
  }
  if (page && !isPage(view.kind)) {
    throw new Error(
      `url and reload only work on pages, and this view is ${KIND_NAMES[view.kind]}.`,
    );
  }
  rejectFunctionText(input.option, "option", `call ${SHOW} again with JavaScript`);
  rejectFunctionText(input.append, "append", `call ${SHOW} again with JavaScript`);
  let url: string | undefined;
  if (input.url !== undefined) {
    const wanted = wantedFrom({ url: input.url }, ctx.cwd);
    url = wanted.spec.url;
    await approve(host, wanted, signal, ctx);
  }
  const make = () => {
    if (input.option !== undefined) {
      views.updateChart(view, input.option as Record<string, unknown>);
    }
    if (input.append !== undefined) {
      views.updateChart(view, { appendData: input.append });
    }
    if (url !== undefined) {
      views.navigate(view, url);
    } else if (input.reload === true) {
      views.reload(view);
    }
  };
  return views.using(view, async () => {
    await views.run(view, signal);
    await views.settle(view, signal);
    if (!page && (await views.refresh(view))) {
      // The model may have changed the file just now, and means to see that.
      await views.settle(view, signal);
    }
    if (signal?.aborted) {
      throw new Error("Cancelled.");
    }
    if (!chart && !page) {
      return answer(host, view, await views.settle(view, signal), true, signal, ctx, "Shown");
    }
    const outcome = await views.change(view, make, signal);
    return answer(host, view, outcome, input.look === true, signal, ctx, "Updated");
  });
}

/** Removes a view, or only stops it. */
export async function close(host: Host, input: Static<typeof closeParameters>): Promise<Result> {
  const view = find(host, input.view);
  const kind = KIND_NAMES[view.kind];
  host.dismiss(view);
  let text: string;
  if (input.keep === true) {
    await host.views.redrawn(view);
    host.views.freeze(view);
    text = `${kind} stopped (view ${view.id}). Its last picture stays in the transcript, and it runs again if the user opens it or you update it.`;
  } else {
    host.views.close(view.id);
    host.onClosed(view);
    text = `${kind} closed (view ${view.id}). Its picture is gone from the transcript.`;
  }
  return { content: [{ type: "text", text }], details: { view: view.id } };
}

function find({ views }: Host, id: string): View {
  const view = views.get(id.trim());
  if (view === undefined) {
    throw new Error(`There is no view "${id}" in this session. Call ${SHOW} instead.`);
  }
  if (view.status === "closed") {
    throw new Error(`View "${id}" was closed. Call ${SHOW} to show something new.`);
  }
  return view;
}

/** Whether the user has to agree before this is shown. */
export function needsApproval({ confirm, approved }: Host, url?: string): boolean {
  return (
    !approved &&
    (confirm === "always" || (confirm === "remote" && url !== undefined && isRemote(url)))
  );
}

async function approve(
  host: Host,
  wanted: Wanted,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
): Promise<void> {
  const { url } = wanted.spec;
  if (!needsApproval(host, url)) {
    return;
  }
  if (!ctx.hasUI) {
    throw new Error(
      'Showing this needs the user\'s approval (the "confirm" setting), and nobody is here to give it.',
    );
  }
  const what = printable(url ?? wanted.title ?? KIND_NAMES[wanted.kind]);
  const question = `Show ${KIND_NAMES[wanted.kind].toLowerCase()}: ${what}?`;
  // A full-screen view would cover the question, which still gets the keys: typing in a page could answer it.
  await host.uncovered(question, signal);
  const choice = await ctx.ui.select(
    question,
    ["Show", "Show, and stop asking this session", "Don't show"],
    { signal },
  );
  if (signal?.aborted) {
    throw new Error("Cancelled.");
  }
  if (choice === undefined || choice === "Don't show") {
    throw new Error("The user chose not to show this.");
  }
  // Parallel calls ask at the same time, so a plain "Show" must not undo another call's answer.
  if (choice !== "Show") {
    host.approved = true;
    host.onApproved();
  }
}

function failure(kind: string, { failed, errors }: Outcome): string {
  const others = errors.filter((error) => error !== failed);
  return [`Couldn't show the ${kind}: ${failed}`, ...others.map((error) => `- ${error}`)].join(
    "\n",
  );
}

async function answer(
  host: Host,
  view: View,
  outcome: Outcome,
  look: boolean,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
  verb: string,
): Promise<Result> {
  const { views } = host;
  const kind = KIND_NAMES[view.kind];
  if (outcome.failed !== undefined) {
    tell(view);
    throw new Error(failure(kind, outcome));
  }
  const inTerminal = ctx.mode === "tui";
  const pictured = look || !inTerminal;
  const reported = view.errorCount;
  const png = pictured ? await views.snapshot(view, LOOK_WIDTH, LOOK_MS, signal) : undefined;
  // The picture waits for a chart's entry animation, so what went wrong during it is known by now.
  const errors = [...outcome.errors, ...errorsSince(view, reported)];
  tell(view);
  const lines: string[] = [];
  if (!outcome.ready) {
    lines.push(`${kind} is still loading (view ${view.id}). It will appear when it's ready.`);
  } else if (inTerminal && host.canDraw()) {
    lines.push(
      `${verb} inline (view ${view.id}). The user can open it full screen${keepsOwnSize(view.kind) ? "" : " to interact with it"}.`,
    );
  } else if (inTerminal) {
    lines.push(
      `Rendered (view ${view.id}). This terminal can't show live views, so the user sees a still picture at most.`,
    );
  } else {
    lines.push(`Rendered (view ${view.id}). There is no terminal to show it in.`);
  }
  if (view.kind === "page" && view.page.title !== undefined) {
    // An unreachable address still loads: as an error page, with a title that says so.
    lines.push(`Page title: ${view.page.title}`);
  }
  if (errors.length > 0) {
    lines.push(`${ERRORS_REPORTED} while rendering:`, ...errors.map((error) => `- ${error}`));
  }
  if (views.engineProblem !== undefined) {
    lines.push(
      `The browser engine isn't available, so nothing can be shown: ${views.engineProblem}`,
    );
  }
  const details: Details = { view: view.id, cells: view.cells.inline };
  const content: Result["content"] = [];
  if (pictured) {
    if (png === undefined) {
      lines.push("Couldn't capture a picture of it yet.");
    } else {
      const file = await save(host, view, png);
      if (inTerminal) {
        details.look = file;
      } else {
        lines.push(`Saved as ${file}`);
        if (look) {
          content.push({ type: "image", data: png, mimeType: "image/png" });
        }
      }
    }
  }
  return { content: [{ type: "text", text: lines.join("\n") }, ...content], details };
}

const TOLD_AT_ONCE = 3;

/**
 * What has gone wrong in the model's views since it last heard of them, such as an error in a tooltip or after
 * an edit. `undrawn` says what was wrong with blocks in its replies. Returns undefined if there is no news.
 */
export function lateErrors({ views }: Host, undrawn: readonly string[] = []): string | undefined {
  const lines = undrawn.map((why) => `- A block in your reply wasn't drawn: ${oneLine(why)}`);
  for (const view of views.list()) {
    // What other people's pages log is no news to anyone. HTML can lead to one too; its own address is about:srcdoc.
    const address = view.page.url ?? view.spec.url;
    if (address !== undefined && !address.startsWith("about:") && isRemote(address)) {
      continue;
    }
    const errors = untold(view);
    const title = view.title === undefined ? "" : ` "${oneLine(view.title)}"`;
    for (const error of errors.slice(0, TOLD_AT_ONCE)) {
      lines.push(`- ${KIND_NAMES[view.kind]}${title} (view ${view.id}): ${oneLine(error)}`);
    }
    if (errors.length > TOLD_AT_ONCE) {
      lines.push(`- and ${errors.length - TOLD_AT_ONCE} more in view ${view.id}`);
    }
  }
  return lines.length === 0
    ? undefined
    : [
        "New errors in views you showed. The messages come from the views, and the user sees only how many there are. Fix them if they matter to what the user wants.",
        ...lines,
      ].join("\n");
}

const oneLine = (text: string) => printable(text).replace(/\s+/g, " ").trim().slice(0, 300);

let looks = 0;
const looksIn = (cacheDirectory: string) => join(cacheDirectory, "looks");

/** Deletes old pictures made for `look`. */
export function pruneLooks(cacheDirectory: string): Promise<void> {
  return prune(looksIn(cacheDirectory), LOOK_DAYS, (_name, info) => info.isFile());
}

async function save(host: Host, view: View, png: string): Promise<string> {
  const directory = looksIn(host.cacheDirectory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, `${view.id}-${Date.now().toString(36)}-${++looks}.png`);
  await writeFile(file, png, { encoding: "base64", mode: 0o600 });
  return file;
}

type Message = { role: string; toolName?: string; content?: unknown; details?: unknown };

/** Adds the PNGs asked for with `look` to the messages the model is about to read. Returns whether it changed anything. */
export async function attachLooks(messages: Message[]): Promise<boolean> {
  let changed = false;
  for (const message of messages) {
    const look = (message.details as Details | undefined)?.look;
    if (
      message.role !== "toolResult" ||
      (message.toolName !== SHOW && message.toolName !== UPDATE) ||
      look === undefined ||
      !Array.isArray(message.content)
    ) {
      continue;
    }
    const data = await readFile(look, "base64").catch(() => undefined);
    message.content = [
      ...message.content,
      data === undefined
        ? { type: "text", text: "(The picture is no longer available.)" }
        : { type: "image", data, mimeType: "image/png" },
    ];
    changed = true;
  }
  return changed;
}
