---
name: tgk-visualize
description: How to make good charts, diagrams and page previews with the tgk_show and tgk_update tools. Load before drawing anything beyond a simple chart, following a live data feed, writing HTML or SVG for the terminal, or previewing a dev server.
---

# Showing things with tgk

`tgk_show` puts a live view in the user's transcript. Pass exactly one of `chart`, `url`, `html`, `svg` or `image`.

`tgk_close` removes a view that is no longer wanted. Don't blank it with `tgk_update`. When a live feed has finished, `keep: true` stops the chart but leaves its last picture.

Keep one idea per view, and add a sentence on what to notice instead of repeating the data. Views and their pictures are visible on screen and saved to disk, so never put secrets or tokens in them.

## Charts

`chart` is an [Apache ECharts](https://echarts.apache.org/en/option.html) option. Every built-in series type works.

```json
{
  "title": { "text": "p95 latency by endpoint", "left": "center" },
  "tooltip": { "trigger": "axis" },
  "xAxis": { "type": "category", "data": ["/search", "/login", "/pay"] },
  "yAxis": { "type": "value", "name": "ms" },
  "series": [{ "type": "bar", "data": [340, 120, 95] }]
}
```

- **Callbacks need JavaScript.** JSON can't hold functions, so `"formatter": "(v) => …"` is rejected. Use a template (`"{b}: {c} ms"`), or pass the whole chart as a string of JavaScript that assigns `option`.
- **Leave out `backgroundColor` and themes.** Charts already match the terminal. Series colors are fine.
- **Put the legend at the bottom** (`"legend": {"bottom": 0}`). It overlaps the title otherwise.
- **Label axes with units**, and sort bars by value unless the categories have an order.
- **Aggregate before plotting.** Thousands of points are fine; millions aren't. Add `dataZoom` to long time series.
- **Below about 14 rows**, tighten the plot: `"grid": {"top": 40, "bottom": 30, "left": 48, "right": 24}`.
- **Word clouds and liquid fills** are custom series: `{"type": "custom", "renderItem": "wordCloud", "itemPayload": {}, "data": [...]}` and `{"type": "custom", "renderItem": "liquidFill", "data": [0.6]}`.

### Data that changes

- **`feed`** follows a newline-delimited JSON file, like `tail -f`. Each line is merged into the option, or adds points with `{"appendData": {"seriesIndex": 0, "data": [[x, y]]}}`. Start the process that writes the file in the background first. Lines are plain JSON, so put any callbacks in the original chart.
- **`tgk_update`** changes a chart you already showed, with `option` or `append`. Use it instead of showing a near-copy.

### Charts inside a reply

An ` ```echarts ` code block holding an option is drawn in place, between your paragraphs. A ` ```tgk ` block takes the same JSON as `tgk_show`, for an SVG or image.

- Use them only if the rules in your instructions mention ` ```echarts ` blocks. Otherwise the user sees the source.
- Start the block at the left margin, not inside a list or quote.
- You get no picture or view id back, and hear of errors only with your next turn. For anything complex, live or worth checking, call `tgk_show`.

## Web pages

- Show a dev server once. Hot reload keeps the view current while you edit.
- A local HTML file reloads by itself when it changes, but not when its CSS or scripts do.
- After an edit, `tgk_update` with `look: true` lets you check the result. Add `reload: true` if the page doesn't reload by itself.
- An address that can't be reached still renders, as an error page. Check the page title in the result.

## Drafts

To revise HTML, an SVG or an image you've shown, pass the new one to `tgk_update` as `html`, `svg` or `image`. It takes the place of the old one. If the view shows a file, just edit the file.

## HTML

- Match the terminal with `var(--tgk-background)` and `var(--tgk-foreground)`. `prefers-color-scheme` works too.
- Size to the viewport (`100%`, `100vh`), not to fixed pixels.
- Libraries load from CDNs. The engine is Ladybird, not Chrome: ordinary HTML, CSS, JavaScript and WebGL work, but Chrome-only features may not.
- Mermaid's arrowheads don't draw. When direction matters, label the edges, or use an ECharts `graph` or `sankey` series.

## SVG

- Always set a `viewBox`. SVGs show at their natural size and only ever shrink, so 13 to 16 units suits text.
- Leave the background transparent and use `currentColor` for lines and labels, so they suit light and dark terminals.

## Saving a PNG file

When the user wants a file rather than a view, run `tg` from the shell. It needs no terminal:

```bash
tg=$(ls -t ${PI_CODING_AGENT_DIR:-~/.pi/agent}/tgk/releases/*/bin/tg | head -1)
"$tg" chart --viewport 1280x720 -o chart.png option.json
"$tg" show --viewport 1280x800 --full-page --wait '#ready' -o page.png http://localhost:3000
```

- `chart` takes the same JSON or JavaScript as `tgk_show`, from a file.
- `show` takes a page, HTML file, SVG or image. `--full-page` captures the whole page instead of the first screen, and `--wait` takes `load`, `idle`, a number of seconds, or a CSS selector.
- If there is no such file, the user has their own `tg`: `/tgk status` shows them where.

## Checking your work

Set `look: true` when layout matters: dense charts, custom HTML, or CSS you just changed. Skip it for simple charts, because the picture costs tokens. Runtime errors come back either way.

To see a view as it is now, such as after the user has changed something in it, call `tgk_update` with only `look: true`.

If the tool says tgk can't be installed or isn't available for this platform, tell the user what it said instead of retrying.
