import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { AppError } from "../../lib/errors.ts";
import { sse } from "../../lib/sse.ts";
import { authOf, requireRole } from "../../plugins/auth.ts";
import { IMPORT_SOURCES, importRepo, importZip, joinWaitlist } from "./service.ts";

const ZIP_LIMIT = 100 * 1024 * 1024;

export async function importRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { ctx } = app;

  // Zip uploads arrive as the raw file.
  app.addContentTypeParser(["application/zip", "application/x-zip-compressed", "application/octet-stream"], { parseAs: "buffer", bodyLimit: ZIP_LIMIT }, (_req, body, done) => done(null, body));

  /**
   * Imports run as server-sent events: `step` {index 0-5, detail}, then `done` {project, result} or
   * `error` {code, message}. Errors before any step (bad link, project limit, repo not found) are plain JSON.
   */
  async function run(reply: Parameters<typeof sse>[0], work: (onStep: (index: number, detail: string) => void) => Promise<unknown>) {
    const stream = sse(reply);
    try {
      const out = await work((index, detail) => stream.send("step", { index, detail }));
      stream.send("done", out);
    } catch (e) {
      if (!stream.started) throw e;
      const err = e instanceof AppError ? e : new AppError(500, "import_failed", "We could not import this app.");
      if (!(e instanceof AppError)) ctx.log.error({ err: e }, "import failed");
      stream.send("error", { code: err.code, message: err.message });
    } finally {
      stream.end();
    }
  }

  r.post(
    "/imports",
    {
      preHandler: requireRole("editor"),
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: { body: z.object({ source: z.enum(IMPORT_SOURCES), repoUrl: z.string().min(5).max(300) }) },
    },
    async (req, reply) => run(reply, (onStep) => importRepo(ctx, authOf(req).workspaceId, authOf(req).user.id, req.body, onStep)),
  );

  r.post(
    "/imports/zip",
    {
      preHandler: requireRole("editor"),
      bodyLimit: ZIP_LIMIT,
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
      schema: { querystring: z.object({ source: z.enum(IMPORT_SOURCES).default("zip"), fileName: z.string().min(1).max(200) }) },
    },
    async (req, reply) => {
      if (!Buffer.isBuffer(req.body) || !req.body.length) throw new AppError(400, "bad_request", "Send the zip file as the request body.");
      const data = new Uint8Array(req.body);
      return run(reply, (onStep) => importZip(ctx, authOf(req).workspaceId, authOf(req).user.id, { source: req.query.source, fileName: req.query.fileName, data }, onStep));
    },
  );

  r.post(
    "/imports/waitlist",
    { preHandler: requireRole("viewer"), config: { rateLimit: { max: 10, timeWindow: "1 minute" } }, schema: { body: z.object({ source: z.string().min(1).max(40), email: z.string().email().max(200) }) } },
    async (req, reply) => {
      await joinWaitlist(ctx, authOf(req).user.id, req.body.source, req.body.email);
      return reply.status(204).send();
    },
  );
}
