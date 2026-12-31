// Draws ```echarts and ```tgk code blocks in the model's replies as live views.
//
// pi lets an extension rewrite a reply's Markdown but not put a component in it. A picture here is ordinary text,
// though, so its rows go in as inline code, as pi's own Mermaid diagrams do. pi keeps the lines it made from a
// reply, so when a view changes what it takes to draw it, everything has to be drawn again.

import { createHash } from "node:crypto";
import type { MarkdownTransformContext, Theme } from "@earendil-works/pi-coding-agent";
import { Marked, type Tokens } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { heading } from "./card.ts";
import { placeholderRows } from "./kitty.ts";
import type { Screen } from "./screen.ts";
import { printable, type ShowInput, type Wanted, wantedFrom } from "./specs.ts";
import { type Host, needsApproval, showParameters } from "./tools.ts";
import { CARD_MARGIN, type View } from "./views.ts";

/** Skips the parsing for replies without such a block, which is nearly all of them. */
const MENTIONED = /(?:`{3}|~{3})[ \t]*(?:echarts|tgk)\b/i;
const CLOSED = /\n {0,3}(?:`{3,}|~{3,})[ \t]*(\n*)$/;
/** Lets events that come together cause one redraw. */
const REFRESH_MS = 50;

export type RepliesOptions = {
  host: Host;
  screen: Screen;
  shortcut: string;
  cwd: () => string;
  theme: () => Theme | undefined;
};

export class Replies {
  readonly #options: RepliesOptions;
  readonly #parser = new Marked();
  /** The views in replies, with the Markdown last drawn for each and the width it was for. */
  readonly #drawn = new Map<View, { text: string; width: number }>();
  #refreshing = false;
  /** Whether a block was left as it is because pictures couldn't be drawn, or not yet. */
  missed = false;

  constructor(options: RepliesOptions) {
    this.#options = options;
    options.host.views.onChange = (view) => {
      const drawn = this.#drawn.get(view);
      if (drawn !== undefined && this.#draw(view, drawn.width) !== drawn.text) {
        this.#refresh();
      }
    };
  }

  transform(markdown: string, context: MarkdownTransformContext): string {
    if (!MENTIONED.test(markdown)) {
      return markdown;
    }
    if (!this.#options.screen.canDraw) {
      this.missed = true;
      return markdown;
    }
    const tokens = this.#parser.lexer(markdown);
    let out = "";
    tokens.forEach((token, index) => {
      const last = index === tokens.length - 1;
      const block = token.type === "code" ? this.#block(token as Tokens.Code, last, context) : "";
      if (block === "") {
        out += token.raw;
        return;
      }
      // Without blank lines around them, the rows would join the paragraphs next to them.
      const gap = out === "" || out.endsWith("\n\n") ? "" : out.endsWith("\n") ? "\n" : "\n\n";
      out += gap + block + (last ? "" : "\n\n");
    });
    return out;
  }

  /** The Markdown to show instead of a code block, or '' to leave it alone. */
  #block(token: Tokens.Code, last: boolean, context: MarkdownTransformContext): string {
    const language = token.lang?.trim().split(/\s+/, 1)[0]?.toLowerCase();
    if (language !== "echarts" && language !== "tgk") {
      return "";
    }
    const closed = CLOSED.exec(token.raw);
    // While it streams, a fence at the very end may still be growing.
    if (closed === null || (context.isStreaming && last && closed[1] === "")) {
      const theme = this.#options.theme();
      return context.isStreaming
        ? codeSpan(theme?.fg("dim", "◆ preparing a view…") ?? "◆ preparing a view…")
        : "";
    }
    let wanted: Wanted;
    try {
      wanted = wantedFrom(inputFrom(language, token.text), this.#options.cwd());
    } catch (error) {
      return this.#problem(token, (error as Error).message);
    }
    const { host } = this.#options;
    if (needsApproval(host, wanted)) {
      return "";
    }
    // The same block always gets the same id, so that a resumed session finds its picture.
    const digest = createHash("sha256").update(`${language}\n${token.text}`).digest("hex");
    const id = `r${digest.slice(0, 16)}`;
    const width = context.availableWidth;
    const view =
      host.views.get(id) ?? host.views.restore(id, wanted, host.views.posterCells(id, width));
    // Only messages from an earlier session, or drawn again from the saved one, have an id.
    if (context.messageId === undefined && view.status === "asleep") {
      view.status = "loading";
      void this.#run(view);
    }
    host.views.fitInline(view, width + 2 * CARD_MARGIN);
    host.views.ensureDrawn(view);
    const text = this.#draw(view, width);
    this.#drawn.set(view, { text, width });
    return view.failure === undefined ? text : this.#problem(token, view.failure);
  }

  async #run(view: View): Promise<void> {
    const { views } = this.#options.host;
    try {
      await views.using(view, async () => {
        await views.run(view);
        await views.settle(view);
      });
    } catch (error) {
      view.status = "failed";
      view.failure = (error as Error).message;
      views.onChange(view);
    }
  }

  #draw(view: View, width: number): string {
    const theme = this.#options.theme();
    if (theme === undefined || view.failure !== undefined) {
      return view.failure ?? "";
    }
    const options = { ...this.#options, view, theme };
    const cells = view.cells.inline;
    const rows = cells === undefined ? [] : placeholderRows(view.images.inline, cells, width);
    const title = printable(view.title ?? "").replace(/\s+/g, " ");
    // Two spaces at the end of a line keep the next one from joining it.
    return [heading(options, title, width, true), ...rows].map(codeSpan).join("  \n");
  }

  /** The block as written, and what's wrong with it. */
  #problem(token: Tokens.Code, message: string): string {
    const line = `✗ ${printable(message).replace(/\s+/g, " ")}`;
    return `${token.raw.trimEnd()}\n\n${codeSpan(this.#options.theme()?.fg("error", line) ?? line)}`;
  }

  #refresh(): void {
    if (this.#refreshing) {
      return;
    }
    this.#refreshing = true;
    setTimeout(() => {
      this.#refreshing = false;
      this.#options.screen.refresh();
    }, REFRESH_MS).unref();
  }

  /** Sends pictures again after pi switches between its regular and fullscreen modes. */
  ensureDrawn(): void {
    for (const view of this.#drawn.keys()) {
      this.#options.host.views.ensureDrawn(view);
    }
  }
}

function inputFrom(language: "echarts" | "tgk", source: string): ShowInput {
  if (language === "echarts") {
    return { chart: source };
  }
  const input: unknown = JSON.parse(source);
  if (!Value.Check(showParameters, input)) {
    throw new Error("A tgk block must hold the same JSON as tgk_show takes.");
  }
  return input as ShowInput;
}

/** Inline code keeps spaces and symbols as they are. The fence has to be longer than any run of backticks inside. */
function codeSpan(line: string): string {
  const longest = Math.max(0, ...[...line.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${line}${fence}`;
}
