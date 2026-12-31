import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, test } from "vite-plus/test";
import { findTg, TGK_VERSION } from "../src/install.ts";

const root = mkdtempSync(join(tmpdir(), "pi-tgk-install-"));
const platform = `${process.platform}-${process.arch}`;
const name = "tgk-test";
const archive = `${name}.tar.gz`;
let server: Server;
let releases = "";
let downloads = 0;
let sha256 = "";
const path = process.env.PATH;

beforeAll(async () => {
  mkdirSync(join(root, name, "bin"), { recursive: true });
  writeFileSync(join(root, name, "bin", "tg"), "#!/bin/sh\n");
  chmodSync(join(root, name, "bin", "tg"), 0o755);
  execFileSync("tar", ["-czf", join(root, archive), "-C", root, name]);
  const bytes = readFileSync(join(root, archive));
  sha256 = createHash("sha256").update(bytes).digest("hex");
  server = createServer((request, response) => {
    downloads += 1;
    const found = request.url === `/v${TGK_VERSION}/${archive}`;
    response
      .writeHead(found ? 200 : 404, { "content-length": found ? bytes.length : 0 })
      .end(found ? bytes : "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  releases = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Hide any real tg, but keep the tools that unpack archives.
  process.env.PATH = "/usr/bin:/bin";
});
afterAll(() => {
  server.close();
  process.env.PATH = path;
  rmSync(root, { recursive: true, force: true });
});

const options = (home: string, digest = sha256) => ({
  tgPath: "",
  install: "auto" as const,
  home: join(root, home),
  releases,
  packages: { [platform]: { name, archive, sha256: digest } },
});

test("downloads once, checks the digest, and reports progress", async () => {
  const progress: string[] = [];
  const found = await findTg({
    ...options("good"),
    onProgress: (message) => progress.push(message),
  });
  assert.deepEqual(found, { path: join(root, "good", TGK_VERSION, "bin", "tg"), from: "download" });
  assert.ok(progress.some((message) => message.includes("100%")));
  const before = downloads;
  await findTg(options("good"));
  assert.equal(downloads, before);
  assert.deepEqual(readdirSync(join(root, "good")), [TGK_VERSION]);
});

test("two sessions can install at the same time", async () => {
  const [one, two] = await Promise.all([findTg(options("race")), findTg(options("race"))]);
  assert.equal(one.path, two.path);
  assert.deepEqual(readdirSync(join(root, "race")), [TGK_VERSION]);
});

test("a download with the wrong digest is never unpacked", async () => {
  const tools = join(root, "tools");
  mkdirSync(tools);
  writeFileSync(join(tools, "tar"), `#!/bin/sh\ntouch '${tools}/unpacked'\n`);
  chmodSync(join(tools, "tar"), 0o755);
  process.env.PATH = `${tools}:/usr/bin:/bin`;
  await assert.rejects(findTg(options("bad", "0".repeat(64))), /SHA-256/);
  process.env.PATH = "/usr/bin:/bin";
  assert.equal(existsSync(join(tools, "unpacked")), false);
  assert.deepEqual(readdirSync(join(root, "bad")), []);
});

test("a damaged release is replaced, and abandoned downloads are cleaned up", async () => {
  const home = join(root, "damaged");
  mkdirSync(join(home, TGK_VERSION, "share"), { recursive: true });
  assert.equal((await findTg(options("damaged"))).from, "download");
  mkdirSync(join(home, ".download-old"));
  const longAgo = Date.now() / 1000 - 9 * 24 * 60 * 60;
  utimesSync(join(home, ".download-old"), longAgo, longAgo);
  await findTg(options("damaged"));
  assert.deepEqual(readdirSync(home), [TGK_VERSION]);
});

test("old releases go once nothing has used them for a while", async () => {
  const home = join(root, "old");
  const age = (name: string, days: number) => {
    const then = Date.now() / 1000 - days * 24 * 60 * 60;
    mkdirSync(join(home, name), { recursive: true });
    utimesSync(join(home, name), then, then);
  };
  age("0.0.1", 15);
  age("0.0.2", 13);
  age("0.0.3", 15);
  age("notes", 15);
  const running = spawn(process.execPath, [
    "-e",
    "setTimeout(() => {}, 60_000)",
    join(home, "0.0.3", "bin", "tg"),
  ]);
  await once(running, "spawn");
  try {
    await findTg(options("old"));
    assert.deepEqual(readdirSync(home).sort(), ["0.0.2", "0.0.3", TGK_VERSION, "notes"].sort());
  } finally {
    running.kill();
    await once(running, "exit");
  }
  // Using a release keeps it.
  age(TGK_VERSION, 30);
  await findTg(options("old"));
  assert.deepEqual(readdirSync(home).sort(), ["0.0.2", TGK_VERSION, "notes"].sort());
  assert.ok(Date.now() - statSync(join(home, TGK_VERSION)).mtimeMs < 60_000);
});

test("missing platforms, missing files and turned-off installs explain what to do", async () => {
  await assert.rejects(
    findTg({ ...options("none"), packages: {} }),
    /no prebuilt package.*Build tg from source/,
  );
  await assert.rejects(
    findTg({
      ...options("404"),
      packages: { [platform]: { name, archive: "gone.tar.gz", sha256 } },
    }),
    /HTTP 404/,
  );
  await assert.rejects(
    findTg({ ...options("never"), install: "never" }),
    /"install" is set to "never"/,
  );
  await assert.rejects(findTg({ ...options("x"), tgPath: "/nope/tg" }), /isn't an executable file/);
  await assert.rejects(findTg({ ...options("x"), tgPath: "bin/tg" }), /must be an absolute path/);
  assert.equal(existsSync(join(root, "never")), false);
});

test("PATH is used only when its tg is this tg", async () => {
  const directory = join(root, "bin");
  mkdirSync(directory);
  const tg = join(directory, "tg");
  writeFileSync(tg, '#!/bin/sh\necho "Telegram client"\n');
  chmodSync(tg, 0o755);
  // The stand-in needs node, but node's own directory could hold a real tg.
  symlinkSync(process.execPath, join(directory, "node"));
  process.env.PATH = `${directory}:/usr/bin:/bin`;
  assert.equal((await findTg(options("good"))).from, "download");
  copyFileSync(join(import.meta.dirname, "fixtures", "fake-tg.mjs"), tg);
  assert.deepEqual(await findTg(options("good")), { path: tg, from: "PATH" });
  process.env.FAKE_TG = "old";
  assert.equal((await findTg(options("good"))).from, "download");
  delete process.env.FAKE_TG;
  // A project could put its own program in a relative PATH entry.
  const node = join(root, "node-only");
  mkdirSync(node);
  symlinkSync(process.execPath, join(node, "node"));
  process.env.PATH = `${relative(process.cwd(), directory)}:${node}:/usr/bin:/bin`;
  assert.equal((await findTg(options("good"))).from, "download");
  process.env.PATH = "/usr/bin:/bin";
});
