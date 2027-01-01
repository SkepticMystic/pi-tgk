// pi without a terminal (`-p` and `--mode rpc`), systems where the renderer can't run, and the package
// that users install.

import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  bars,
  PI,
  processesOf,
  RED,
  RELEASES,
  REPO,
  setUp,
  test as base,
  until,
} from "./driver.ts";
import { Model } from "./model.ts";
import { Shot } from "./shot.ts";

const exec = promisify(execFile);
const chart = bars(RED, [50, 100]);
// Debian 12's C library. Starting a program through its loader is how to run it on that library.
const DEBIAN = "/opt/debian12";
const ON_DEBIAN = [`${DEBIAN}/ld-linux-x86-64.so.2`, "--library-path", DEBIAN];

/** A request to the user in RPC mode. */
type Question = {
  id: string;
  method: string;
  message?: string;
  title?: string;
  options?: string[];
};
type Started = {
  /** Variables for pi. */
  env?: Record<string, string>;
  /** What runs Node, if not the system itself. */
  through?: string[];
};

/** A user's folder, where pi runs without a terminal. */
class User {
  readonly home: string;
  readonly model: Model;
  #pi: ChildProcess | undefined;
  #output = "";
  #errors = "";

  constructor(home: string, model: Model) {
    this.home = home;
    this.model = model;
  }

  get tgk(): string {
    return join(this.home, "agent/tgk");
  }

  get env(): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH,
      HOME: this.home,
      PI_CODING_AGENT_DIR: join(this.home, "agent"),
      PI_OFFLINE: "1",
    };
  }

  start(args: string[], { env = {}, through = [] }: Started = {}): void {
    const command = [...through, process.execPath, PI, "-e", join(REPO, "src/index.ts"), ...args];
    this.#pi = spawn(command[0]!, command.slice(1), {
      cwd: join(this.home, "work"),
      env: { ...this.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#pi.stdout!.setEncoding("utf8").on("data", (text) => (this.#output += text));
    this.#pi.stderr!.setEncoding("utf8").on("data", (text) => (this.#errors += text));
  }

  /** Runs `pi -p`, and returns what it printed. */
  async print(options?: Started): Promise<{ output: string; errors: string }> {
    this.start(["-p", "go"], options);
    await this.ended();
    return { output: this.#output, errors: this.#errors };
  }

  /** Closes pi's input, which ends it once it has nothing left to do. */
  async ended(): Promise<void> {
    this.#pi!.stdin!.end();
    const code = await until("pi to exit", () => this.#pi!.exitCode?.toString());
    assert.equal(code, "0", this.#errors);
    await until(
      "everything pi started to exit",
      async () => (await processesOf(this.home)).length === 0,
    );
  }

  /** In RPC mode: sends a prompt or a command. */
  prompt(message: string): void {
    this.#send({ type: "prompt", message });
  }

  /** In RPC mode: waits for a request to the user that reads like this. Each is returned once. */
  async asked(method: "notify" | "select", text: RegExp): Promise<Question> {
    return until(
      () => `a ${method} with ${text} in:\n${this.#output}`,
      () => {
        const lines = this.#output.split("\n");
        // The last line may not be complete yet.
        const at = lines.slice(0, -1).findIndex((line) => {
          const request = JSON.parse(line) as Question;
          return request.method === method && text.test(request.message ?? request.title ?? "");
        });
        if (at < 0) return undefined;
        this.#output = lines.toSpliced(at, 1).join("\n");
        return JSON.parse(lines[at]!) as Question;
      },
    );
  }

  /** In RPC mode: answers a question. */
  answer({ id, options }: Question, value: string): void {
    assert.ok(options?.includes(value), `no "${value}" in ${options?.join(", ")}`);
    this.#send({ type: "extension_ui_response", id, value });
  }

  /** What the model got for the tools it called in this turn, counted from 0. */
  async result(turn: number): Promise<{ text: string; images: Buffer[] }> {
    return until(
      () => `the result of turn ${turn} in:\n${this.#output}`,
      () => this.model.requests.length > turn + 1 && this.model.result(turn + 1),
    );
  }

  async stop(): Promise<void> {
    this.#pi?.kill("SIGKILL");
    await this.model.stop();
  }

  #send(command: object): void {
    this.#pi!.stdin!.write(`${JSON.stringify(command)}\n`);
  }
}

const test = base.extend<{ user: User }>({
  // oxlint-disable-next-line no-empty-pattern -- Vitest insists on a pattern here.
  user: async ({}, use) => {
    const user = new User(await mkdtemp(join(tmpdir(), "e2e-")), await Model.start());
    await setUp(user.home, user.model);
    await use(user);
    await user.stop();
  },
});

/** The picture that a result says was saved. */
async function saved(text: string): Promise<Shot> {
  const file = /^Saved as (.+\.png)$/m.exec(text)?.[1];
  assert.ok(file, `no saved picture in: ${text}`);
  return Shot.from(await readFile(file));
}

test("pi -p saves a picture of each view, and shows it to a model that looks", async ({ user }) => {
  user.model.turns.push(
    { tools: [["tgk_show", { chart, look: true }]] },
    { tools: [["tgk_show", { chart }]] },
    { text: "All done." },
  );
  const { output } = await user.print();
  assert.equal(output.trim(), "All done.");

  const looked = await user.result(0);
  assert.match(looked.text, /There is no terminal to show it in\./);
  assert.ok((await saved(looked.text)).box(RED));
  assert.equal(looked.images.length, 1);
  assert.ok((await Shot.from(looked.images[0]!)).box(RED));

  const shown = await user.result(1);
  assert.ok((await saved(shown.text)).box(RED));
  assert.equal(shown.images.length, 0);
});

test("pi -p shows pages on this machine, but none on another", async ({ user, site }) => {
  const { url, visits } = await site({ "/here": "here", "/there": "there" });
  user.model.turns.push(
    { tools: [["tgk_show", { url: `${url}/here` }]] },
    { tools: [["tgk_show", { url: `${url.replace("127.0.0.1", "remote.test")}/there` }]] },
  );
  await user.print();
  assert.match((await user.result(0)).text, /^Rendered/);
  assert.match((await user.result(1)).text, /needs the user's approval .* nobody is here/);
  assert.deepEqual(visits, ["/here"]);
});

test("a program that runs pi is asked before a page on another machine is opened", async ({
  user,
  site,
}) => {
  const { url, visits } = await site({ "/yes": "yes", "/no": "no" });
  const remote = url.replace("127.0.0.1", "remote.test");
  user.model.turns.push(
    { tools: [["tgk_show", { url: `${remote}/no` }]] },
    { tools: [["tgk_show", { url: `${remote}/yes` }]] },
  );
  user.start(["--mode", "rpc"]);
  user.prompt("go");
  user.answer(await user.asked("select", /remote\.test:\d+\/no/), "Don't show");
  assert.match((await user.result(0)).text, /The user chose not to show this\./);

  const question = await user.asked("select", /remote\.test:\d+\/yes/);
  assert.deepEqual(visits, []);
  user.answer(question, "Show");
  assert.match((await user.result(1)).text, /^Rendered/);
  assert.deepEqual(visits, ["/yes"]);
  await user.ended();
});

test("a program that runs pi can ask for the status, but not for a view", async ({ user }) => {
  await writeFile(join(user.home, "work/page.html"), "page");
  user.start(["--mode", "rpc"]);
  user.prompt("/tgk page.html");
  await user.asked("notify", /only in interactive mode/);
  user.prompt("/tgk status");
  const { message } = await user.asked("notify", /^Renderer: /);
  assert.match(message!, /^Renderer: tgk [\d.]+ from .*\/bin\/tg\)$/m);
  assert.match(message!, /not interactive$/m);
  assert.ok((await processesOf(user.home)).length > 1, "the renderer runs until pi ends");
  await user.ended();
});

test("settings that can't be read mean a warning, a question before every view, and no download", async ({
  user,
}) => {
  await writeFile(join(user.home, "agent/tgk.json"), `{ "confirm": "never", `);
  await rm(join(user.tgk, "releases"));
  user.model.turns.push(
    { tools: [["tgk_show", { title: "Sales", chart }]] },
    { tools: [["tgk_show", { title: "Costs", chart }]] },
  );
  user.start(["--mode", "rpc"]);
  await user.asked("notify", /tgk\.json isn't valid JSON/);
  user.prompt("go");
  user.answer(await user.asked("select", /Sales/), "Show");
  assert.match((await user.result(0)).text, /"install" is set to "never"/);
  user.answer(await user.asked("select", /Costs/), "Don't show");
  await user.ended();
});

test("a misspelled confirm setting is reported, and every view asks", async ({ launch }) => {
  const pi = await launch({ terminal: "kitty", config: { confirm: "nevr" } });
  await pi.reads(/"confirm"\s+must\s+be\s+one\s+of/);
  await pi.ask(
    "chart them",
    { tools: [["tgk_show", { title: "Sales", chart }]] },
    { tools: [["tgk_show", { title: "Costs", chart }]] },
  );
  await pi.reads("Show chart: Sales?");
  assert.equal((await pi.shot()).box(RED), undefined);
  await pi.key("Return");
  await pi.sees(RED);
  await pi.reads("Show chart: Costs?");
});

test("nothing is downloaded when the settings forbid it", async ({ user }) => {
  await setUp(user.home, user.model, { install: "never" });
  await rm(join(user.tgk, "releases"));
  user.model.turns.push({ tools: [["tgk_show", { chart }]] });
  await user.print();
  assert.match((await user.result(0)).text, /No tg binary was found, and "install" is set to/);
  assert.ok(!(await readdir(user.tgk)).includes("releases"));
});

test("on a Linux that is too old, the model hears why, and nothing is downloaded", async ({
  user,
}) => {
  await rm(join(user.tgk, "releases"));
  user.model.turns.push({ tools: [["tgk_show", { chart }]] });
  await user.print({ through: ON_DEBIAN });
  assert.match(
    (await user.result(0)).text,
    /needs glibc 2\.39 or later, and this system has 2\.36\./,
  );
  assert.ok(!(await readdir(user.tgk)).includes("releases"));
});

test("without the browser engine, the model and /tgk status say what is missing", async ({
  user,
}) => {
  user.model.turns.push({ tools: [["tgk_show", { chart }]] });
  user.start(["--mode", "rpc"], { env: { TGK_LADYBIRD_HOST: "/nonexistent" } });
  user.prompt("go");
  assert.match((await user.result(0)).text, /there is no Ladybird host at \/nonexistent/);
  user.prompt("/tgk status");
  await user.asked("notify", /^Browser engine: unavailable.*\/nonexistent$/m);
  await user.ended();
});

// tgk 0.2.0 decodes images in the browser engine too, so they don't work either.
test("known bug: without the browser engine, /tgk status says that images still work", async ({
  user,
}) => {
  user.model.turns.push({ tools: [["tgk_show", { image: join(REPO, "docs/inline.png") }]] });
  user.start(["--mode", "rpc"], { env: { TGK_LADYBIRD_HOST: "/nonexistent" } });
  user.prompt("go");
  assert.match(
    (await user.result(0)).text,
    /^Couldn't show the Image: there is no Ladybird host at \/nonexistent/,
  );
  user.prompt("/tgk status");
  await user.asked("notify", /^Browser engine: unavailable, so only images work\./m);
  await user.ended();
});

test("a browser engine that can't start is an error, not an endless wait", async ({ user }) => {
  // With the libraries of an older system, it fails as it does where some are missing.
  const engine = join(user.home, "engine");
  const real = `${RELEASES}/"$(ls ${RELEASES})"/libexec/tgk/runtime/libexec/tgk-ladybird-host`;
  await writeFile(engine, `#!/bin/sh\nexec ${ON_DEBIAN.join(" ")} ${real} "$@"\n`);
  await chmod(engine, 0o755);
  user.model.turns.push({ tools: [["tgk_show", { chart }]] });
  await user.print({ env: { TGK_LADYBIRD_HOST: engine } });
  assert.match((await user.result(0)).text, /Couldn't show the Chart: .*exited before/);
});

test("the package that users install has all it needs, and nothing else", async ({
  launch,
  user,
}) => {
  const run = (command: string, ...args: string[]) =>
    exec(command, args, { cwd: user.home, env: user.env });
  const { stdout } = await run("npm", "pack", "--ignore-scripts", "--json", REPO);
  const [{ filename, files }] = JSON.parse(stdout);
  const paths = files.map(({ path }: { path: string }) => path);
  assert.ok(paths.includes("skills/tgk-visualize/SKILL.md"));
  assert.deepEqual(
    paths.filter(
      (path: string) => !/^(src|skills)\/|^(package\.json|LICENSE|[A-Z_]+\.md)$/.test(path),
    ),
    [],
  );

  // pi takes the path of a .tgz for an extension's source. npm's own way to name one works.
  await run(process.execPath, PI, "install", `npm:pi-tgk@file:${join(user.home, filename)}`);
  const pi = await launch({ after: user, installed: true });
  await pi.ask("chart it", { tools: [["tgk_show", { chart }]] });
  await pi.sees(RED);
  assert.match(JSON.stringify(pi.model.requests[0]), /tgk-visualize/);
});
