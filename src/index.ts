// pi-tgk: live charts, web pages, SVGs and images in the pi transcript, drawn by Terminal Graphics Kit.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  copyToClipboard,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { colorToHex, Container, type KeyId, rgbColor, Text } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { browse } from "./browser.ts";
import { Card, titleOf } from "./card.ts";
import { configPath, loadConfig } from "./config.ts";
import { FullScreen } from "./fullscreen.ts";
import { type Found, findTg } from "./install.ts";
import { transmit } from "./kitty.ts";
import { Replies } from "./replies.ts";
import { detectGraphics, Screen } from "./screen.ts";
import {
  KIND_NAMES,
  printable,
  type ShowInput,
  type Wanted,
  wantedFrom,
  wantedFromArgument,
} from "./specs.ts";
import {
  attachLooks,
  type Details,
  ERRORS_REPORTED,
  type Host,
  pruneLooks,
  SHOW,
  show,
  showParameters,
  UPDATE,
  update,
  updateParameters,
} from "./tools.ts";
import { type View, Views } from "./views.ts";

const ENTRY = "tgk-view";
const REPLY_GUIDELINE = `To put a chart in the middle of an explanation, write its ECharts option as JSON in an \`\`\`echarts code block, which the user sees drawn in place. Use ${SHOW} instead to get errors back or to change the chart later, and a \`\`\`json block when the user wants to read the option itself.`;
// Pictures to send again when pi leaves its fullscreen mode and prints the transcript.
const REPLAYED = 8;

type Entry = { wanted: Wanted; details: Details };

export default function tgk(pi: ExtensionAPI): void {
  const home = join(getAgentDir(), "tgk");
  const cacheDirectory = join(home, "posters");
  const { config, problems } = loadConfig(getAgentDir());
  const screen = new Screen();

  let context: ExtensionContext | undefined;
  let background: string | null = config.background || null;
  let found: Found | undefined;
  let fullScreen = false;

  const copy = (text: string) => void copyToClipboard(text).catch(() => undefined);
  const views = new Views({
    screen,
    cacheDirectory,
    liveViews: config.liveViews,
    idleMinutes: config.idleMinutes,
    copy,
    theme: () => ({
      scheme: context?.mode === "tui" ? (context.ui.theme.appearance ?? null) : null,
      background,
      motion: config.motion,
    }),
    locate: async (signal) => {
      try {
        found = await findTg({
          tgPath: config.tgPath,
          install: config.install,
          home: join(home, "releases"),
          signal,
          onProgress: (message) => {
            context?.ui.setStatus("tgk", message);
            for (const listener of host.progress) {
              listener(message);
            }
          },
        });
        return found.path;
      } finally {
        context?.ui.setStatus("tgk", undefined);
      }
    },
  });

  const host: Host = {
    views,
    cacheDirectory,
    confirm: config.confirm,
    approved: false,
    canDraw: () => screen.canDraw,
    progress: new Set(),
  };

  const open = async (view: View): Promise<void> => {
    if (context?.mode !== "tui" || fullScreen) {
      return;
    }
    if (!screen.canDraw) {
      context.ui.notify(
        `Can't show live views here: ${screen.graphics.terminal}, ${screen.graphics.reason}.`,
        "warning",
      );
      return;
    }
    fullScreen = true;
    try {
      await context.ui.custom<void>(
        (_tui, theme, _keys, done) =>
          new FullScreen({
            view,
            views,
            screen,
            theme,
            close: () => done(),
            browse: (url) => browse(url, copy),
          }),
        {
          overlay: true,
          overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left", margin: 0 },
        },
      );
    } finally {
      fullScreen = false;
      screen.redraw();
    }
  };

  const replies = new Replies({
    host,
    screen,
    shortcut: config.shortcut,
    cwd: () => context?.cwd ?? process.cwd(),
    theme: () => context?.ui.theme,
  });
  pi.registerMarkdownTransformer((markdown, reply) => replies.transform(markdown, reply), {
    messageTypes: ["assistant"],
  });

  const cardFor = (view: View, theme: Theme, last: unknown): Card => {
    const options = { view, views, screen, theme, shortcut: config.shortcut, onOpen: open };
    if (last instanceof Card && last.options.view === view) {
      last.options = options;
      last.invalidate();
      return last;
    }
    return new Card(options);
  };

  // ── Tools ──────────────────────────────────────────────────────────────────────────────────

  pi.registerTool({
    name: SHOW,
    label: "Show",
    description:
      "Show a live, interactive chart, web page, HTML document, SVG, or image in the user's terminal. Pass exactly one of chart, url, html, svg, or image. " +
      "Charts are themed to match the terminal, so leave backgroundColor unset; give them a title, tooltip, and labeled axes, and put legends at the bottom. " +
      "Returns a view id for tgk_update, plus any errors from the chart or page.",
    promptSnippet: "Show a live chart, web page, HTML, SVG, or image in the terminal",
    promptGuidelines: [
      `Use ${SHOW} when a picture explains data, a layout, or a structure faster than text, then say what to notice in a sentence instead of repeating the data.`,
      `Use ${UPDATE} to change a view you already showed with ${SHOW}, instead of showing a near-duplicate.`,
    ],
    parameters: showParameters,
    renderShell: "self",
    execute: (_id, params, signal, onUpdate, ctx) =>
      show(host, params as ShowInput, signal, onUpdate, ctx),
    // The card has its own title line, and it needs the view id that only the result has.
    renderCall: (_args, theme, { executionStarted, isPartial, expanded, args }) => {
      const parts = new Container();
      if (!executionStarted && isPartial) {
        parts.addChild(new Text(theme.fg("dim", "◆ preparing a view…"), 1, 0));
      }
      if (expanded) {
        parts.addChild(new Text(theme.fg("muted", printableJson(args)), 1, 0));
      }
      return parts;
    },
    renderResult: (result, _options, theme, { args, cwd, isError, lastComponent }) => {
      const details = result.details as Details | undefined;
      if (isError || details?.view === undefined) {
        return new Text(theme.fg("error", `✗ ${printableLines(textOf(result.content))}`), 1, 0);
      }
      if (details.progress !== undefined) {
        return new Text(theme.fg("dim", `◆ ${printable(details.progress)}`), 1, 0);
      }
      let view = views.get(details.view);
      if (view === undefined) {
        try {
          // The session holds the arguments as the model wrote them, before pi dropped nulls and converted types.
          const given = Object.fromEntries(
            Object.entries(args).filter(([, value]) => value !== null),
          );
          const input = Value.Convert(showParameters, structuredClone(given)) as ShowInput;
          view = views.restore(details.view, wantedFrom(input, cwd), details.cells);
        } catch {
          return new Text(theme.fg("muted", printableLines(textOf(result.content))), 1, 0);
        }
      }
      return cardFor(view, theme, lastComponent);
    },
  });

  pi.registerTool({
    name: UPDATE,
    label: "Update view",
    description:
      "Change a view shown by tgk_show: merge an ECharts option, append points to a series, send a page to a new URL, or reload it. Returns any errors. " +
      "Set look to see the result.",
    promptSnippet: "Update a chart or page shown with tgk_show",
    parameters: updateParameters,
    renderShell: "self",
    // Updates to one view must apply in the order they were made.
    executionMode: "sequential",
    execute: (_id, params, signal, _onUpdate, ctx) => update(host, params, signal, ctx),
    renderCall: (args, theme, { expanded }) => {
      const what = args.option
        ? "option"
        : args.append
          ? "new points"
          : args.url
            ? printable(String(args.url))
            : args.reload
              ? "reload"
              : "";
      const line = `${theme.fg("accent", "◆")} ${theme.bold("Update")} ${theme.fg("muted", `${printable(String(args.view ?? ""))}${what === "" ? "" : ` · ${what}`}`)}`;
      return new Text(expanded ? `${line}\n${theme.fg("muted", printableJson(args))}` : line, 1, 0);
    },
    renderResult: (result, { expanded }, theme, { isError }) => {
      const text = printableLines(textOf(result.content));
      const failed = isError || text.includes(ERRORS_REPORTED);
      return failed || expanded
        ? new Text(theme.fg(failed ? "error" : "muted", text), 1, 0)
        : new Container();
    },
  });

  pi.on("before_agent_start", ({ systemPromptOptions }) => {
    // Where these blocks aren't drawn, the user would be left with the source of the chart.
    const draws = screen.canDraw && (host.confirm !== "always" || host.approved);
    const rules = systemPromptOptions.toolGuidelines?.[SHOW];
    if (draws && rules !== undefined && !rules.includes(REPLY_GUIDELINE)) {
      systemPromptOptions.toolGuidelines![SHOW] = [...rules, REPLY_GUIDELINE];
    }
  });

  pi.on("context", async ({ messages }, ctx) => {
    const sees = ctx.model?.input.includes("image") ?? false;
    return sees && (await attachLooks(messages as never)) ? { messages } : undefined;
  });

  // ── /tgk ───────────────────────────────────────────────────────────────────────────────────

  pi.registerEntryRenderer<Entry>(ENTRY, (entry, _options, theme) => {
    const { wanted, details } = entry.data ?? {};
    if (wanted === undefined || details?.view === undefined) {
      return undefined;
    }
    return cardFor(views.restore(details.view, wanted, details.cells), theme, undefined);
  });

  pi.registerCommand("tgk", {
    description: "Show a file or URL, open a view full screen, or check the renderer",
    getArgumentCompletions: (prefix) =>
      [
        { value: "open", label: "open", description: "Open a view full screen" },
        { value: "status", label: "status", description: "Check the terminal and the renderer" },
        { value: "stop", label: "stop", description: "Freeze every view and stop the renderer" },
      ].filter((item) => item.value.startsWith(prefix) && item.value !== prefix),
    handler: async (raw, ctx) => {
      const argument = raw.trim();
      try {
        if (argument === "" || argument === "status") {
          ctx.ui.notify(printableLines(await status(ctx)), "info");
        } else if (argument === "stop") {
          await views.stop();
          screen.redraw();
          ctx.ui.notify("Stopped the tgk renderer. Open a view to start it again.", "info");
        } else if (argument === "open") {
          await pick(ctx);
        } else {
          await showArgument(argument, ctx);
        }
      } catch (error) {
        ctx.ui.notify(printableLines((error as Error).message), "error");
      }
    },
  });

  const showArgument = async (argument: string, ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") {
      throw new Error("/tgk shows files and pages only in interactive mode.");
    }
    const wanted = wantedFromArgument(argument, ctx.cwd, (path) => readFileSync(path, "utf8"));
    const view = await views.create(wanted, async (created) => {
      await views.run(created);
      // The entry is saved once, so wait until the picture's size is known.
      await views.settle(created);
      if (created.failure !== undefined) {
        throw new Error(created.failure);
      }
      return created;
    });
    pi.appendEntry<Entry>(ENTRY, { wanted, details: { view: view.id, cells: view.cells.inline } });
  };

  const pick = async (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") {
      throw new Error("/tgk open works only in interactive mode.");
    }
    const all = views.list();
    if (all.length === 0) {
      ctx.ui.notify("There are no views in this session yet.", "info");
      return;
    }
    if (all.length === 1) {
      await open(all[0]!);
      return;
    }
    const labels = all.map((view) => {
      const title = titleOf(view);
      return `${KIND_NAMES[view.kind]}${title === "" ? "" : ` · ${title}`} (${view.id})`;
    });
    const choice = await ctx.ui.select("Open full screen", labels);
    const view = choice === undefined ? undefined : all[labels.indexOf(choice)];
    if (view !== undefined) {
      await open(view);
    }
  };

  const status = async (ctx: ExtensionContext): Promise<string> => {
    let renderer: string;
    try {
      await views.renderer.start();
      renderer = `tgk ${views.renderer.version} from ${found?.from === "download" ? "its own download" : found?.from === "PATH" ? "PATH" : "the tgPath setting"} (${found?.path})`;
    } catch (error) {
      renderer = `not running: ${(error as Error).message}`;
    }
    const { terminal, mode, reason } = screen.graphics;
    const all = views.list();
    const draws =
      ctx.mode !== "tui"
        ? "not interactive"
        : mode === "none"
          ? `no live views (${reason})`
          : `live views over ${mode === "shm" ? "shared memory" : "inline PNG"} (${reason})`;
    return [
      `Renderer: ${renderer}`,
      ...(views.engineProblem === undefined
        ? []
        : [`Browser engine: unavailable, so only images work. ${views.engineProblem}`]),
      `Terminal: ${terminal}, ${draws}`,
      `Views: ${all.length}, ${all.filter((view) => view.open).length} live`,
      `Settings: ${configPath(getAgentDir())}`,
      ...problems.map((problem) => `  ! ${problem}`),
      "Usage: /tgk <file or URL> [--height rows] · /tgk open · /tgk stop",
    ].join("\n");
  };

  if (config.shortcut !== "") {
    pi.registerShortcut(config.shortcut as KeyId, {
      description: "Open the latest tgk view full screen",
      handler: (ctx) => {
        const latest = views.list()[0];
        if (latest === undefined) {
          ctx.ui.notify("There are no views in this session yet.", "info");
          return;
        }
        return open(latest);
      },
    });
  }

  let sent = "";
  const sendTheme = () => {
    const now = JSON.stringify([context?.ui.theme.appearance, background]);
    if (now !== sent) {
      sent = now;
      views.sendTheme();
    }
  };
  let matching: NodeJS.Timeout | undefined;
  let closing = false;
  // pi invalidates everything for many reasons, so look again only once things are quiet. The
  // background has to be asked for each time: it decides whether charts are light or dark.
  const matchTheme = () => {
    clearTimeout(matching);
    if (closing) {
      return;
    }
    matching = setTimeout(() => {
      // pi pauses stdin when it stops its TUI, which can be well before session_shutdown reaches us. The
      // terminal's replies would then go to the shell, or to a program pi started.
      if (config.background !== "" || screen.tui === undefined || process.stdin.isPaused()) {
        sendTheme();
        return;
      }
      screen.tui.queryTerminalColors({ timeoutMs: 1000 }).then((colors) => {
        if (colors.background !== undefined) {
          const { r, g, b } = colors.background;
          background = colorToHex(rgbColor(r, g, b));
        }
        sendTheme();
      }, sendTheme);
    }, 100).unref();
  };

  // ── Session ────────────────────────────────────────────────────────────────────────────────

  pi.on("session_start", async (_event, ctx) => {
    context = ctx;
    void pruneLooks(cacheDirectory);
    if (problems.length > 0) {
      const message = `${configPath(getAgentDir())}: ${problems.join("; ")}`;
      if (ctx.hasUI) {
        ctx.ui.notify(message, "warning");
      } else {
        console.error(message);
      }
    }
    if (ctx.mode !== "tui") {
      return;
    }
    screen.graphics = await detectGraphics(config);
    // An empty widget is the supported way to reach the terminal that pi draws on.
    ctx.ui.setWidget("tgk", (tui) => {
      screen.attach(tui);
      return {
        render: () => {
          replies.ensureDrawn();
          return [];
        },
        invalidate: matchTheme,
      };
    });
    // Later theme changes arrive through the widget's invalidate().
    matchTheme();
    // A resumed session's replies may have been drawn before it was known that pictures can be.
    if (replies.missed && screen.canDraw) {
      screen.refresh();
    } else {
      screen.redraw();
    }
  });

  pi.on("session_shutdown", async ({ reason }) => {
    // Before anything that waits: nobody reads the terminal's replies once pi has stopped.
    closing = true;
    clearTimeout(matching);
    const replay = reason === "quit" && context?.mode === "tui" && screen.canDraw;
    // Give the renderer a moment to save its last pictures, but don't make quitting feel slow.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 500);
      void views.stop().then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    if (replay) {
      // On quitting fullscreen mode, pi prints the transcript to the normal screen, which has none of the
      // pictures. Ended by a signal, it does that only after this handler, so send them last of all.
      let pictures = "";
      for (const view of views.list().slice(0, REPLAYED)) {
        const png = await views.poster(view);
        if (png !== undefined && view.cells.inline !== undefined) {
          pictures += transmit(
            view.images.inline,
            view.cells.inline,
            { png },
            screen.graphics.tmux,
          );
        }
      }
      process.once("exit", () => process.stdout.write(pictures));
    }
    screen.detach();
    context = undefined;
  });
}

function textOf(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content
    .map((block) => (block.type === "text" ? (block.text ?? "") : ""))
    .join("\n")
    .trim();
}

function printableLines(text: string): string {
  return text.split("\n").map(printable).join("\n");
}

function printableJson(value: unknown): string {
  const lines = JSON.stringify(value, null, 2)?.split("\n") ?? [];
  const shown = lines
    .slice(0, 60)
    .map((line) => printable(line.length > 400 ? `${line.slice(0, 400)}…` : line));
  return [...shown, ...(lines.length > 60 ? [`… ${lines.length - 60} more lines`] : [])].join("\n");
}
