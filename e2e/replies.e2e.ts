// Charts that the model writes in the middle of its replies.

import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { bars, BLUE, GREEN, RED, type Session, test, until } from "./driver.ts";

const block = (language: string, content: unknown) =>
  `\`\`\`${language}\n${typeof content === "string" ? content : JSON.stringify(content)}\n\`\`\``;
const systemPrompt = (pi: Session) => JSON.stringify(pi.model.requests[0]!.messages[0]!.content);

/** The lines on the screen that aren't empty, with one # for each row of a picture. */
async function lines(pi: Session): Promise<string[]> {
  const text = (await pi.text()).replace(/▓+/g, "#");
  return text.split("\n").flatMap((line) => line.trim() || []);
}

test("a chart and an SVG in a reply are drawn between its paragraphs", async ({ launch }) => {
  const pi = await launch({ terminal: "kitty" });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60"><rect width="200" height="60" fill="${GREEN}"/></svg>`;
  const text = [
    "Before both.",
    block("echarts", { ...bars(RED, [100]), title: { text: "Sales" } }),
    "Between them.",
    block("tgk", { svg, title: "Badge" }),
    "After both.",
  ].join("\n\n");
  await pi.ask("explain", { text });
  await pi.answered();
  const inline = await pi.sees(RED);
  await pi.sees(GREEN);
  assert.match(systemPrompt(pi), /```echarts/);
  const shown = (await lines(pi)).join("\n");
  assert.match(
    shown,
    /Before both\.\n◆ Chart · Sales .*\n(#\n)+Between them\.\n◆ SVG · Badge.*\n(#\n)+After both\./,
  );

  // pi doesn't pass on clicks in replies, so nothing may happen, however long one waits.
  await pi.click(inline);
  await sleep(700);
  assert.equal((await pi.sees(RED)).height, inline.height);
  await pi.key("ctrl+alt+g");
  await pi.reads("Esc to return");
});

test("blocks that can't be drawn say why to the user and the model", async ({ launch }) => {
  const pi = await launch({ terminal: "kitty" });
  const text = `${block("tgk", '{"svg": oops}')}\n\n${block("echarts", "option = nowhere.data")}`;
  await pi.ask("explain", { text });
  await pi.reads(/"svg": oops[^]*✗ .*JSON/);
  await pi.reads(/option = nowhere\.data[^]*✗ .*nowhere/);
  await pi.ask("what happened", { text: "Sorry." });
  await until("the model to be asked again", () => pi.model.requests.length > 1);
  const told = JSON.stringify(pi.model.requests[1]!.messages);
  assert.match(told, /A block in your reply wasn't drawn: .*JSON/);
  assert.match(told, /New errors in views you showed.*nowhere/);
});

test("with approval on, a chart in a reply waits until the user stops being asked", async ({
  launch,
}) => {
  const pi = await launch({ terminal: "kitty", mode: "regular", config: { confirm: "always" } });
  const chart = { ...bars(RED, [100]), grid: { top: 10 } };
  await pi.ask("explain", { text: `Look:\n\n${block("echarts", chart)}\n\nDone.` });
  await pi.reads(/"series"[^]*Done\./);
  assert.doesNotMatch(systemPrompt(pi), /```echarts/);
  const costs = { chart: bars(BLUE, [100]), title: "Costs", height: 8 };
  await pi.ask("and the costs", { tools: [["tgk_show", costs]] });
  await pi.reads(/Show chart: Costs\?[^]*Show, and stop asking this session/);
  assert.equal((await pi.shot()).box(BLUE), undefined);
  await pi.key("Down", "Return");
  await pi.sees(BLUE);
  await pi.sees(RED);
});
