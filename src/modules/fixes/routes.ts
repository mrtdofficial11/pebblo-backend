import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { authOf, requireRole } from "../../plugins/auth.ts";
import { AiError } from "../builder/ai/types.ts";
import * as fixesService from "./service.ts";

const idParams = z.object({ id: z.string().min(3).max(120) });

export async function fixRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { ctx } = app;

  /**
   * Writes a fix for one finding, streamed as server-sent events: `step` {index 0-3}, then
   * `done` {fix} or `error` {code, message}. Uses one AI fix, given back if it fails.
   * Errors before the stream (402 no fixes left, 400, 404) come back as normal JSON.
   */
  r.post(
    "/findings/:id/fix",
    { preHandler: requireRole("editor"), config: { rateLimit: { max: 10, timeWindow: "1 minute" } }, schema: { params: idParams } },
    async (req, reply) => {
      const auth = authOf(req);
      const ctrl = new AbortController();
      let started = false;
      let finished = false;
      const send = (event: string, data: unknown) => {
        if (!started) {
          started = true;
          reply.hijack();
          reply.raw.writeHead(200, {
            ...(reply.getHeaders() as Record<string, string>),
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            "x-accel-buffering": "no",
          });
          reply.raw.on("close", () => {
            if (!finished) ctrl.abort();
          });
        }
        if (!reply.raw.writableEnded) reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      try {
        const fix = await fixesService.generate(ctx, auth.workspaceId, req.params.id, auth.user.id, ctrl.signal, (index) => send("step", { index }));
        send("done", { fix });
      } catch (e) {
        // Before the stream starts, let the normal error handler answer (402, 404, 400).
        if (!started) throw e;
        if (!ctrl.signal.aborted) {
          const err = e instanceof AiError ? e : new AiError("unavailable", "The AI service did not respond.");
          if (!(e instanceof AiError)) req.log.error({ err: e }, "fix generation failed");
          send("error", { code: err.code, message: `${err.message.replace(/ No credits were used\.?/, "")} Your AI fix was not used.`.trim() });
        }
      } finally {
        finished = true;
        if (started) reply.raw.end();
      }
    },
  );

  r.post("/fixes/:id/pull-request", { preHandler: requireRole("editor"), config: { rateLimit: { max: 10, timeWindow: "1 minute" } }, schema: { params: idParams } }, async (req) =>
    fixesService.openPullRequest(ctx, authOf(req).workspaceId, req.params.id, authOf(req).user.id),
  );

  r.post("/fixes/:id/apply", { preHandler: requireRole("editor"), schema: { params: idParams } }, async (req) =>
    fixesService.apply(ctx, authOf(req).workspaceId, req.params.id, authOf(req).user.id),
  );
}
