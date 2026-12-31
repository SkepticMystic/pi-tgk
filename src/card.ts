// Draws a view in the transcript: one title line, then the picture.

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  getCapabilities,
  Image,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { placeholderRows } from "./kitty.ts";
import type { Screen } from "./screen.ts";
import { KIND_NAMES, printable } from "./specs.ts";
import { CARD_MARGIN, MAX_COUNTED, type View, type Views } from "./views.ts";

export type CardOptions = {
  view: View;
  views: Views;
  screen: Screen;
  theme: Theme;
  shortcut: string;
  onOpen: (view: View) => void;
};

export class Card implements Component {
  options: CardOptions;
  #key = "";
  #lines: readonly string[] = [];
  #image: Image | undefined;
  #loaded: number | undefined;

  constructor(options: CardOptions) {
    this.options = options;
  }

  render(width: number): readonly string[] {
    const { view, views, screen } = this.options;
    const margin = width > 2 * CARD_MARGIN ? " ".repeat(CARD_MARGIN) : "";
    const room = Math.max(1, width - 2 * CARD_MARGIN);
    if (screen.canDraw) {
      views.fitInline(view, room);
      views.ensureDrawn(view);
    }
    const picture = screen.canDraw ? view.cells.inline : undefined;
    const fallback = screen.canDraw || view.status === "closed" ? undefined : this.#still();
    const title = titleOf(view);
    if (view.settled) {
      view.caption = title;
    }
    const line = margin + heading(this.options, title, room);
    const key = JSON.stringify([width, line, view.failure, picture, fallback !== undefined]);
    if (key === this.#key && fallback === undefined) {
      return this.#lines;
    }
    this.#key = key;
    const lines = [line];
    if (view.failure !== undefined) {
      lines.push(
        ...wrapTextWithAnsi(this.options.theme.fg("error", printable(view.failure)), room).map(
          (line) => margin + line,
        ),
      );
    } else if (picture !== undefined) {
      lines.push(
        ...placeholderRows(view.images.inline, picture, room).map((line) => margin + line),
      );
    } else if (fallback !== undefined) {
      lines.push(...fallback.render(width));
    }
    this.#lines = lines;
    return lines;
  }

  /** Where live views can't be drawn, pi's own image support shows the last picture saved to disk. */
  #still(): Image | undefined {
    const { view, views, screen, theme } = this.options;
    const available = view.posters > 0 || view.status === "asleep";
    if (available && this.#loaded !== view.posters && getCapabilities().images !== null) {
      this.#loaded = view.posters;
      void views.poster(view).then((png) => {
        if (png !== undefined) {
          this.#image = new Image(
            png,
            "image/png",
            { fallbackColor: (text) => theme.fg("muted", text) },
            { maxWidthCells: 100 },
          );
          screen.redraw();
        }
      });
    }
    return this.#image;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left" || !this.options.screen.canDraw) {
      return undefined;
    }
    this.options.onOpen(this.options.view);
    return { handled: true };
  }

  invalidate(): void {
    this.#key = "";
  }
}

type HeadingOptions = Pick<CardOptions, "view" | "screen" | "theme" | "shortcut">;

/**
 * The title line. `inReply` is for one inside a reply, where pi doesn't pass on clicks, and where a change means
 * drawing the whole transcript again. So it doesn't say that a view is loading, or count errors as they come.
 */
export function heading(
  options: HeadingOptions,
  title: string,
  room: number,
  inReply = false,
): string {
  const { view, theme } = options;
  const mark = view.status === "failed" ? theme.fg("error", "✗") : theme.fg("accent", "◆");
  const errors = errorsIn(options, inReply);
  const left = `${mark} ${theme.bold(KIND_NAMES[view.kind])}${title === "" ? "" : theme.fg("muted", ` · ${title}`)}`;
  // On a narrow card, errors matter more than how to open it.
  for (const action of [hint(options, inReply), ""]) {
    const rest = errors !== "" && action !== "" ? ` · ${action}` : action;
    const space = room - visibleWidth(errors + rest) - 2;
    if (errors + rest !== "" && space >= 16) {
      const right = theme.fg("error", errors) + theme.fg("dim", rest);
      return `${truncateToWidth(left, space, "…", true)}  ${right}`;
    }
  }
  return truncateToWidth(left, room, "…");
}

/** The title to show for a view, or '' if it has none. */
export function titleOf(view: View): string {
  // Once a view settles, its card keeps the title it has: in pi's regular mode, changing a line that has
  // scrolled away repaints the whole transcript and clears the scrollback.
  if (view.caption !== undefined) {
    return view.caption;
  }
  const own =
    view.kind === "page" ? (view.page.title ?? view.title) : (view.title ?? view.page.title);
  // Untitled chart and HTML documents report the renderer's internal names.
  return own === undefined || own === "tg chart" || own.startsWith("about:")
    ? printable(view.title ?? "")
    : printable(own);
}

function errorsIn({ view, screen }: HeadingOptions, inReply: boolean): string {
  // In pi's regular mode the count waits for the view to settle, for the same reason that titles are fixed.
  const live = screen.tui?.mode === "fullscreen" && !inReply;
  const count = live ? view.problems : view.settledProblems;
  if (count === 0 || view.status === "failed" || view.status === "closed") {
    return "";
  }
  return count > MAX_COUNTED ? `${MAX_COUNTED}+ errors` : `${count} error${count === 1 ? "" : "s"}`;
}

function hint({ view, screen, shortcut }: HeadingOptions, inReply: boolean): string {
  if (view.status === "closed") {
    return "closed";
  }
  if (!screen.canDraw || view.status === "failed") {
    return "";
  }
  if (view.status === "loading" && !view.settled && !inReply) {
    return "loading…";
  }
  if (view.shrunk === false) {
    // It already has its full size.
    return "";
  }
  const action = view.status === "asleep" ? "load" : "expand";
  return !inReply && screen.tui?.mode === "fullscreen"
    ? `click to ${action}`
    : shortcut === ""
      ? `/tgk open to ${action}`
      : `${shortcut} to ${action}`;
}
