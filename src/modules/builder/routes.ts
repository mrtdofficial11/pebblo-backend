import type { FastifyInstance } from "fastify";
import { listAssets } from "../sites/assets.ts";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { badRequest } from "../../lib/errors.ts";
import { authOf, requireAuth, requireRole } from "../../plugins/auth.ts";
import { chargeUpTo, refundCredits, spendCredits } from "../billing/service.ts";
import * as projects from "../projects/service.ts";
import { AiError, type AiResult } from "./ai/types.ts";
import * as builder from "./service.ts";
import { assertAiAllowed } from "../workspaces/bootstrap.ts";

const idParams = z.object({ id: z.string().min(3).max(64) });

/** The builder document. Checked for shape and size; the frontend owns the details inside. */
const stateBody = z
  .object({
    messages: z.array(z.record(z.string(), z.unknown())).max(2000),
    files: z.array(z.object({ path: z.string().min(1).max(300), content: z.string() }).passthrough()).max(500),
    html: z.string(),
    versions: z.array(z.record(z.string(), z.unknown())).max(300),
  })
  .passthrough();

const MAX_PROMPT_FILES_BYTES = 1_500_000;
const messageBody = z.object({
  text: z.string().trim().min(1, "Type a request first.").max(8000),
  mode: z.enum(["plan", "build"]),
  files: z.array(z.object({ path: z.string().min(1).max(300), content: z.string() })).max(300),
  currency: z.enum(["INR", "USD"]),
  instructions: z.string().max(4000).optional(),
});

export async function builderRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { db } = app.ctx;

  r.get("/projects/:id/builder", { preHandler: requireAuth, schema: { params: idParams } }, async (req) => {
    const p = await projects.get(db, authOf(req).workspaceId, req.params.id);
    return (await builder.getState(db, p.id)).state;
  });

  r.put(
    "/projects/:id/builder",
    { preHandler: requireRole("editor"), bodyLimit: 8 * 1_048_576, schema: { params: idParams, body: stateBody } },
    async (req, reply) => {
      const auth = authOf(req);
      const p = await projects.get(db, auth.workspaceId, req.params.id);
      await builder.saveState(db, p.id, auth.user.id, req.body);
      return reply.status(204).send();
    },
  );

  /**
   * Sends a request to the AI and streams the reply as server-sent events:
   * `text` {chunk}, `step` {label}, then `done` {reply, alertCrossed} or `error` {code, message}.
   * Credits are charged before the AI starts (402 if there are not enough) and refunded if it fails.
   * Stopping a reply part-way keeps the charge, since the AI already did the work.
   */
  r.post(
    "/projects/:id/messages",
    {
      preHandler: requireRole("editor"),
      bodyLimit: 4 * 1_048_576,
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: { params: idParams, body: messageBody },
    },
    async (req, reply) => {
      const auth = authOf(req);
      const project = await projects.get(db, auth.workspaceId, req.params.id);
      const body = req.body;
      const size = body.files.reduce((n, f) => n + f.content.length, 0);
      if (size > MAX_PROMPT_FILES_BYTES) throw badRequest("This project is too large to send to the AI in one go. Remove large generated files first.");

      const rates = app.ctx.env;
      const promptChars = size + (body.instructions?.length ?? 0);
      const cost = builder.creditsToReserve(body.text, body.mode, promptChars, rates);
      await assertAiAllowed(db, auth.workspaceId);
      const charge = await spendCredits(db, auth.workspaceId, cost);
      const runId = await builder.startRun(db, { workspaceId: auth.workspaceId, projectId: project.id, userId: auth.user.id, mode: body.mode, credits: cost });

      // From here on the response is a stream; errors go out as `error` events.
      reply.hijack();
      reply.raw.writeHead(200, {
        ...(reply.getHeaders() as Record<string, string>),
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      const send = (event: string, data: unknown) => {
        if (!reply.raw.writableEnded) reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      const ctrl = new AbortController();
      let finished = false;
      reply.raw.on("close", () => {
        if (!finished) ctrl.abort();
      });

      const steps: string[] = [];
      const step = (label: string) => {
        steps.push(label);
        send("step", { label });
      };
      step(body.instructions?.trim() ? "Read your project and its instructions" : "Read your project");

      let result: AiResult | undefined;
      try {
        for await (const ev of app.ctx.ai.reply({
          mode: body.mode,
          text: body.text,
          projectName: project.name,
          files: body.files,
          instructions: body.instructions,
          currency: body.currency,
          assets: await listAssets(app.ctx, authOf(req).workspaceId, project.id).catch(() => []),
          signal: ctrl.signal,
        })) {
          if (ev.type === "text") send("text", { chunk: ev.chunk });
          else if (ev.type === "step") step(ev.label);
          else result = ev.result;
        }
        if (ctrl.signal.aborted) throw new Error("stopped");
        if (!result) throw new AiError("bad_output", "The AI did not finish its reply. No credits were used. Please try again.");

        const existing = new Set(body.files.map((f) => f.path));
        for (const path of Object.keys(result.edits)) step(existing.has(path) ? `Updated ${path}` : `Created ${path}`);
        if (body.mode === "plan") step("Planned the next steps");

        // Settle against the tokens the AI really used: give back what was not needed, or charge the rest.
        const actual = builder.creditsForUsage(body.text, body.mode, result.usage, rates);
        let credits = cost;
        let alertCrossed = charge.alertCrossed;
        if (actual < cost) {
          await refundCredits(db, auth.workspaceId, cost - actual);
          credits = actual;
        } else if (actual > cost) {
          const more = await chargeUpTo(db, auth.workspaceId, actual - cost);
          credits = cost + more.charged;
          alertCrossed = more.alertCrossed ?? alertCrossed;
        }

        send("done", {
          reply: {
            text: result.text,
            steps,
            edits: result.edits,
            suggestions: result.suggestions,
            credits,
            summary: result.summary || "AI edit",
            ...(result.previewHtml ? { previewHtml: result.previewHtml } : {}),
          },
          alertCrossed,
        });
        await builder.finishRun(db, runId, { status: "done", model: result.model, usage: result.usage, credits });
      } catch (e) {
        if (ctrl.signal.aborted) {
          await builder.finishRun(db, runId, { status: "stopped" });
        } else {
          await refundCredits(db, auth.workspaceId, cost);
          const err = e instanceof AiError ? e : new AiError("unavailable", "The AI service did not respond. No credits were used.");
          if (!(e instanceof AiError)) req.log.error({ err: e }, "builder reply failed");
          await builder.finishRun(db, runId, { status: "failed", error: e instanceof Error ? e.message : String(e), credits: 0 });
          send("error", { code: err.code, message: err.message });
        }
      } finally {
        finished = true;
        reply.raw.end();
      }
    },
  );
}
