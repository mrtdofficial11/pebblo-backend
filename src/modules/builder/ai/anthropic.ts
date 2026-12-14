import Anthropic from "@anthropic-ai/sdk";
import type { FastifyBaseLogger } from "fastify";
import { AiError, type AiEvent, type AiProvider, type AiRequest, type FixRequest, type FixResult } from "./types.ts";
import { FIX_SYSTEM_PROMPT, PROPOSE_FIX_TOOL, fixUserContent, proposeFixInput } from "./fix-prompt.ts";
import { SYSTEM_PROMPT, WRITE_FILES_TOOL, userContent, writeFilesInput } from "./prompt.ts";

/**
 * Claude through the official SDK, streamed. The chat reply streams as text; file changes come
 * back through the write_files tool (one turn, never executed as a loop). Refusals fall back to
 * another model on Anthropic's side (`fallbacks: "default"`).
 */
export function anthropicProvider(opts: { model: string; log: FastifyBaseLogger; client?: Anthropic }): AiProvider {
  // The zero-argument client reads ANTHROPIC_API_KEY (or an `ant auth login` profile).
  let client = opts.client;

  const getClient = () => {
    try {
      return (client ??= new Anthropic());
    } catch (e) {
      opts.log.error({ err: e }, "Anthropic client could not start");
      throw new AiError("not_configured", "The AI is not set up on this server yet. No credits were used.");
    }
  };

  return {
    fix: (req: FixRequest) => writeFix(getClient(), opts.model, opts.log, req),

    async *reply(req: AiRequest): AsyncGenerator<AiEvent> {
      client = getClient();

      const stream = client.beta.messages.stream(
        {
          model: opts.model,
          max_tokens: 64_000,
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          output_config: { effort: req.mode === "build" ? "high" : "medium" },
          system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
          ...(req.mode === "build" ? { tools: [{ ...WRITE_FILES_TOOL, eager_input_streaming: true }] } : {}),
          messages: [{ role: "user", content: userContent(req) }],
        },
        { signal: req.signal },
      );

      let text = "";
      let wroteFiles = false;
      let message: Anthropic.Beta.BetaMessage;
      try {
        for await (const ev of stream) {
          if (ev.type === "content_block_start" && ev.content_block.type === "tool_use" && !wroteFiles) {
            wroteFiles = true;
            yield { type: "step", label: "Writing the changes" };
          } else if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
            text += ev.delta.text;
            yield { type: "text", chunk: ev.delta.text };
          }
        }
        message = await stream.finalMessage();
      } catch (e) {
        if (req.signal.aborted) throw e;
        throw toAiError(e, opts.log);
      }

      if (message.stop_reason === "refusal") {
        throw new AiError("refused", "The AI could not help with that request. Try asking in a different way. No credits were used.");
      }
      const tool = message.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use" && b.name === WRITE_FILES_TOOL.name);
      if (tool && message.stop_reason === "max_tokens") {
        throw new AiError("bad_output", "The changes were too large to finish in one reply. Ask for a smaller step. No credits were used.");
      }

      const usage = usageOf(message.usage);
      if (!tool) {
        yield { type: "result", result: { text, edits: {}, summary: "", suggestions: [], model: message.model, usage } };
        return;
      }
      // Eager input streaming means the API did not validate the tool input: check it here.
      const parsed = writeFilesInput.safeParse(tool.input);
      if (!parsed.success) {
        opts.log.warn({ issues: parsed.error.issues.slice(0, 5) }, "write_files input failed validation");
        throw new AiError("bad_output", "The AI's changes came back incomplete. No credits were used. Please try again.");
      }
      const edits = Object.fromEntries(parsed.data.files.map((f) => [f.path, f.content]));
      yield {
        type: "result",
        result: {
          text,
          edits,
          summary: parsed.data.summary,
          suggestions: parsed.data.suggestions,
          ...(parsed.data.preview_html ? { previewHtml: parsed.data.preview_html } : {}),
          model: message.model,
          usage,
        },
      };
    },
  };
}

/** One fix: a single streamed turn whose answer comes back through the propose_fix tool. */
async function writeFix(client: Anthropic, model: string, log: FastifyBaseLogger, req: FixRequest): Promise<FixResult> {
  const stream = client.beta.messages.stream(
    {
      model,
      max_tokens: 64_000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "high" },
      system: [{ type: "text", text: FIX_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      tools: [{ ...PROPOSE_FIX_TOOL, eager_input_streaming: true }],
      messages: [{ role: "user", content: fixUserContent(req) }],
    },
    { signal: req.signal },
  );
  let message: Anthropic.Beta.BetaMessage;
  try {
    let told = false;
    for await (const ev of stream) {
      if (!told && ev.type === "content_block_start" && ev.content_block.type === "tool_use") {
        told = true;
        req.onWriting?.();
      }
    }
    message = await stream.finalMessage();
  } catch (e) {
    if (req.signal.aborted) throw e;
    throw toAiError(e, log);
  }
  if (message.stop_reason === "refusal") throw new AiError("refused", "The AI could not write a fix for this one. Use the steps under \"How to fix\".");
  const tool = message.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use" && b.name === PROPOSE_FIX_TOOL.name);
  if (!tool) {
    const said = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ").trim();
    throw new AiError("bad_output", said ? `No safe automatic fix: ${said.slice(0, 300)}` : "The AI could not find a safe fix for this one.");
  }
  if (message.stop_reason === "max_tokens") throw new AiError("bad_output", "The fix was too large to write in one go.");
  const parsed = proposeFixInput.safeParse(tool.input);
  if (!parsed.success) {
    log.warn({ issues: parsed.error.issues.slice(0, 5) }, "propose_fix input failed validation");
    throw new AiError("bad_output", "The AI's fix came back incomplete.");
  }
  return {
    explanation: parsed.data.explanation,
    risk: parsed.data.risk,
    riskReason: parsed.data.risk_reason,
    files: parsed.data.files,
    model: message.model,
    usage: usageOf(message.usage),
  };
}

function toAiError(e: unknown, log: FastifyBaseLogger): AiError {
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
    log.error({ err: e }, "Anthropic credentials were rejected");
    return new AiError("not_configured", "The AI is not set up on this server yet. No credits were used.");
  }
  if (e instanceof Anthropic.RateLimitError) {
    return new AiError("busy", "The AI is busy right now. Wait a minute and try again. No credits were used.");
  }
  if (e instanceof Anthropic.APIError) {
    log.error({ err: e, status: e.status }, "Anthropic API error");
    return new AiError("unavailable", "The AI service did not respond. No credits were used.");
  }
  if (e instanceof Error && /authentication|api key|apiKey/i.test(e.message)) {
    log.error({ err: e }, "No Anthropic credentials");
    return new AiError("not_configured", "The AI is not set up on this server yet. No credits were used.");
  }
  log.error({ err: e }, "AI stream failed");
  return new AiError("unavailable", "The AI service did not respond. No credits were used.");
}

/**
 * Input tokens priced like plain input: cache writes cost 1.25x and cache reads 0.05x the input price, and
 * `input_tokens` leaves both out, so credits would otherwise miss part of what a reply costs.
 */
function usageOf(u: { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null }) {
  const input = u.input_tokens + (u.cache_creation_input_tokens ?? 0) * 1.25 + (u.cache_read_input_tokens ?? 0) * 0.05;
  return { inputTokens: Math.ceil(input), outputTokens: u.output_tokens };
}
