import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { anthropicProvider } from "../src/modules/builder/ai/anthropic.ts";
import type { AiEvent, AiRequest } from "../src/modules/builder/ai/types.ts";

/** Replays a recorded Messages API event stream, so the real SDK parsing runs without the network. */
function fakeClient(events: object[], capture: { body?: any } = {}) {
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    capture.body = JSON.parse(String(init?.body));
    const sse = events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream", "request-id": "req_test" } });
  };
  return new Anthropic({ apiKey: "test-key", fetch, maxRetries: 0 });
}

const log = { error: () => undefined, warn: (...a: unknown[]) => process.env.DEBUG_LOG && console.log(JSON.stringify(a)) } as any;
const request = (mode: "plan" | "build" = "build"): AiRequest => ({
  mode,
  text: "Add a contact form",
  projectName: "Glow Salon",
  files: [{ path: "index.html", content: "<h1>Hi</h1>" }],
  instructions: "Use friendly language",
  currency: "INR",
  signal: new AbortController().signal,
});

const start = { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 120, output_tokens: 1 } } };
const textBlock = (text: string) => [
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
];
const toolBlock = (input: object, name = "write_files", index = 1) => {
  const json = JSON.stringify(input);
  const mid = Math.floor(json.length / 2);
  return [
    { type: "content_block_start", index, content_block: { type: "tool_use", id: "toolu_1", name, input: {} } },
    { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(0, mid) } },
    { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(mid) } },
    { type: "content_block_stop", index },
  ];
};
const end = (stop_reason: string) => [
  { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 340 } },
  { type: "message_stop" },
];

async function collect(gen: AsyncGenerator<AiEvent>) {
  const out: AiEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

describe("Claude provider", () => {
  it("streams text, then returns the validated file edits", async () => {
    const capture: { body?: any } = {};
    const input = { files: [{ path: "src/Contact.tsx", content: "export const Contact = () => null;" }], summary: "Added a contact form", suggestions: ["Add a map"], preview_html: "<html></html>" };
    const ai = anthropicProvider({ model: "claude-opus-5-5", log, client: fakeClient([start, ...textBlock("Done. "), ...toolBlock(input), ...end("tool_use")], capture) });
    const out = await collect(ai.reply(request()));

    expect(out[0]).toEqual({ type: "text", chunk: "Done. " });
    expect(out[1]).toEqual({ type: "step", label: "Writing the changes" });
    expect(out[2]).toEqual({
      type: "result",
      result: { text: "Done. ", edits: { "src/Contact.tsx": "export const Contact = () => null;" }, summary: "Added a contact form", suggestions: ["Add a map"], previewHtml: "<html></html>", model: "claude-opus-5-5", usage: { inputTokens: 120, outputTokens: 340 } },
    });

    // The request: current model, refusal fallbacks, cached system prompt, eager tool streaming.
    expect(capture.body).toMatchObject({ model: "claude-opus-5-5", fallbacks: "default", stream: true, output_config: { effort: "high" } });
    expect(capture.body.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(capture.body.tools[0]).toMatchObject({ name: "write_files", eager_input_streaming: true });
    expect(capture.body.messages[0].content).toContain("<project_instructions>\nUse friendly language");
  });

  it("sends no tools in plan mode", async () => {
    const capture: { body?: any } = {};
    const ai = anthropicProvider({ model: "claude-opus-5-5", log, client: fakeClient([start, ...textBlock("1. Plan"), ...end("end_turn")], capture) });
    const out = await collect(ai.reply(request("plan")));
    expect(capture.body.tools).toBeUndefined();
    expect(out.at(-1)).toMatchObject({ type: "result", result: { text: "1. Plan", edits: {} } });
  });

  it("rejects unsafe paths from the model", async () => {
    const input = { files: [{ path: "../../etc/passwd", content: "x" }], summary: "x", suggestions: [] };
    const ai = anthropicProvider({ model: "claude-opus-5-5", log, client: fakeClient([start, ...toolBlock(input), ...end("tool_use")]) });
    await expect(collect(ai.reply(request()))).rejects.toMatchObject({ code: "bad_output" });
  });

  it("treats a cut-off tool call and a refusal as failures", async () => {
    const input = { files: [{ path: "a.ts", content: "x" }], summary: "x", suggestions: [] };
    const cut = anthropicProvider({ model: "claude-opus-5-5", log, client: fakeClient([start, ...toolBlock(input), ...end("max_tokens")]) });
    await expect(collect(cut.reply(request()))).rejects.toMatchObject({ code: "bad_output" });
    const refused = anthropicProvider({ model: "claude-opus-5-5", log, client: fakeClient([start, ...end("refusal")]) });
    await expect(collect(refused.reply(request()))).rejects.toMatchObject({ code: "refused" });
  });

  it("maps a rejected API key to a clear message", async () => {
    const fetch = async () => new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }), { status: 401, headers: { "content-type": "application/json" } });
    const ai = anthropicProvider({ model: "claude-opus-5-5", log, client: new Anthropic({ apiKey: "bad", fetch, maxRetries: 0 }) });
    await expect(collect(ai.reply(request()))).rejects.toMatchObject({ code: "not_configured" });
  });
});

describe("Claude fix writer", () => {
  const fixRequest = (onWriting?: () => void) => ({
    finding: { ruleKey: "no-viewport", severity: "medium", title: "Page is not set up for phones", explanation: "x", why: "y", howToFix: "z", file: "index.html", line: 1 },
    projectName: "Glow Salon",
    files: [{ path: "index.html", content: "<head></head>" }],
    allPaths: ["index.html"],
    retryNote: "The problem is still there after the change.",
    ...(onWriting ? { onWriting } : {}),
    signal: new AbortController().signal,
  });

  it("returns the validated fix from propose_fix", async () => {
    const capture: { body?: any } = {};
    let writing = 0;
    const input = { files: [{ path: "index.html", content: "<head><meta name=viewport></head>" }], explanation: "Phones now show the page at the right size.", risk: "low", risk_reason: "Only adds a tag." };
    const ai = anthropicProvider({ model: "claude-opus-5-5", log, client: fakeClient([start, ...toolBlock(input, "propose_fix", 0), ...end("tool_use")], capture) });
    const fix = await ai.fix(fixRequest(() => writing++));
    expect(fix).toMatchObject({ explanation: input.explanation, risk: "low", riskReason: "Only adds a tag.", files: input.files, model: "claude-opus-5-5" });
    expect(writing).toBe(1);
    expect(capture.body.tools[0]).toMatchObject({ name: "propose_fix", eager_input_streaming: true });
    expect(capture.body.messages[0].content).toContain("<previous_attempt_failed>");
  });

  it("explains when the AI declines to fix", async () => {
    const ai = anthropicProvider({ model: "claude-opus-5-5", log, client: fakeClient([start, ...textBlock("The key must be rotated by hand."), ...end("end_turn")]) });
    await expect(ai.fix(fixRequest())).rejects.toMatchObject({ code: "bad_output", message: expect.stringContaining("rotated by hand") });
  });

  it("rejects unsafe paths", async () => {
    const input = { files: [{ path: "../etc/passwd", content: "x" }], explanation: "x", risk: "low", risk_reason: "x" };
    const ai = anthropicProvider({ model: "claude-opus-5-5", log, client: fakeClient([start, ...toolBlock(input, "propose_fix", 0), ...end("tool_use")]) });
    await expect(ai.fix(fixRequest())).rejects.toMatchObject({ code: "bad_output" });
  });
});
