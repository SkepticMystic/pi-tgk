// A model that says what the test tells it to, behind the OpenAI API that pi speaks.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** One answer: text, tool calls, or both. */
export type Turn = { text?: string; tools?: Array<[name: string, args: object]> };
type Part = { type: string; text?: string; image_url?: { url: string } };
type Message = { role: string; content: string | Part[] | null };
export type Request = { messages: Message[]; tools?: Array<{ function: { name: string } }> };
/** What the model gets to see of its last tool calls. */
export type Result = { text: string; images: Buffer[] };

export class Model {
  /** Answers still to give. */
  readonly turns: Turn[] = [];
  /** Every request so far, as pi sent it. */
  readonly requests: Request[] = [];
  readonly #server: Server;
  #calls = 0;

  private constructor() {
    this.#server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        if (request.method !== "POST") {
          response.end("{}");
          return;
        }
        this.requests.push(JSON.parse(Buffer.concat(chunks).toString()));
        const { text, tools } = this.turns.shift() ?? { text: "Done." };
        response.writeHead(200, { "content-type": "text/event-stream" });
        const say = (delta: object, finish_reason: string | null = null) =>
          response.write(
            `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
          );
        say({ role: "assistant", content: "" });
        // In pieces, as a real one would.
        for (const piece of text?.match(/[\s\S]{1,24}/g) ?? []) say({ content: piece });
        for (const [index, [name, args]] of (tools ?? []).entries()) {
          this.#calls += 1;
          say({
            tool_calls: [
              {
                index,
                id: `call_${this.#calls}`,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          });
        }
        say({}, tools === undefined ? "stop" : "tool_calls");
        response.end("data: [DONE]\n\n");
      });
    });
  }

  static async start(): Promise<Model> {
    const model = new Model();
    await new Promise<void>((resolve) => model.#server.listen(0, "127.0.0.1", resolve));
    return model;
  }

  /** The entry for pi's models.json. */
  get provider(): object {
    return {
      baseUrl: `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/v1`,
      api: "openai-completions",
      apiKey: "none",
      models: [{ id: "scripted", input: ["text", "image"] }],
    };
  }

  /** What the tools called in the turn before request `index` returned. Counts from the end if negative. */
  result(index = -1): Result | undefined {
    const messages = this.requests.at(index)?.messages ?? [];
    const from = messages.findLastIndex(({ role }) => role === "assistant");
    const after = messages.slice(from + 1);
    if (from < 0 || !after.some(({ role }) => role === "tool")) return undefined;
    const parts = after.flatMap(({ content }): Part[] =>
      typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []),
    );
    return {
      text: parts.flatMap(({ text }) => text ?? []).join("\n"),
      images: parts.flatMap(({ image_url }) =>
        image_url === undefined ? [] : Buffer.from(image_url.url.split(",")[1]!, "base64"),
      ),
    };
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }
}
