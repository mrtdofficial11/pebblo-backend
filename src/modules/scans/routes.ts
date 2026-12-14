import { loadReportPdf } from "./report-pdf.ts";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { authOf, requireAuth, requireRole } from "../../plugins/auth.ts";
import * as schedule from "./schedule.ts";
import * as scansService from "./service.ts";

const idParams = z.object({ id: z.string().min(3).max(120) });

export async function scanRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { ctx } = app;
  const { db } = ctx;

  r.get("/scans", { preHandler: requireAuth }, async (req) => scansService.list(db, authOf(req).workspaceId));

  r.post(
    "/projects/:id/scans",
    { preHandler: requireRole("editor"), config: { rateLimit: { max: 10, timeWindow: "1 minute" } }, schema: { params: idParams } },
    async (req, reply) => reply.status(201).send(await scansService.start(ctx, authOf(req).workspaceId, req.params.id, authOf(req).user.id)),
  );

  r.get("/scans/:id", { preHandler: requireAuth, schema: { params: idParams } }, async (req) => scansService.report(db, authOf(req).workspaceId, req.params.id));

  /** Cheap status for the progress bar while a scan runs. */
  /** The finished report as a PDF (no code snippets, so it is safe to share). */
  r.get("/scans/:id/pdf", { preHandler: requireAuth, schema: { params: idParams }, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { pdf, fileName } = await loadReportPdf(db, authOf(req).workspaceId, req.params.id);
    return reply
      .header("content-type", "application/pdf")
      .header("content-disposition", `attachment; filename="${fileName}"`)
      .header("cache-control", "private, no-store")
      .send(pdf);
  });

  r.get("/scans/:id/progress", { preHandler: requireAuth, schema: { params: idParams } }, async (req) =>
    scansService.progress(db, authOf(req).workspaceId, req.params.id),
  );

  r.patch(
    "/scans/:id",
    { preHandler: requireRole("editor"), schema: { params: idParams, body: z.object({ publicLink: z.boolean() }) } },
    async (req, reply) => {
      await scansService.setPublicLink(db, authOf(req).workspaceId, req.params.id, req.body.publicLink);
      return reply.status(204).send();
    },
  );

  r.post(
    "/findings/:id/ignore",
    { preHandler: requireRole("editor"), schema: { params: idParams, body: z.object({ reason: z.string().trim().min(1, "Say why you are ignoring it.").max(300) }) } },
    async (req) => (await scansService.setFindingStatus(db, authOf(req).workspaceId, req.params.id, "ignored", req.body.reason)).finding,
  );

  r.patch(
    "/findings/:id",
    { preHandler: requireRole("editor"), schema: { params: idParams, body: z.object({ status: z.enum(["open", "fixed", "ignored"]) }) } },
    async (req) => scansService.setFindingStatus(db, authOf(req).workspaceId, req.params.id, req.body.status),
  );

  /** Anyone with the link, once the owner turns sharing on. No code or file names. */
  r.get("/public/scans/:id", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } }, schema: { params: idParams } }, async (req) =>
    scansService.publicReport(db, req.params.id),
  );

  r.get("/rescan-schedules", { preHandler: requireAuth }, async (req) => schedule.list(db, authOf(req).workspaceId));
  r.get("/projects/:id/rescan-schedule", { preHandler: requireAuth, schema: { params: idParams } }, async (req) =>
    schedule.get(db, authOf(req).workspaceId, req.params.id),
  );
  r.put(
    "/projects/:id/rescan-schedule",
    {
      preHandler: requireRole("editor"),
      schema: { params: idParams, body: z.object({ enabled: z.boolean(), weekday: z.number().int().min(0).max(6), alertOnDrop: z.boolean() }) },
    },
    async (req) => schedule.save(db, authOf(req).workspaceId, req.params.id, req.body),
  );
}
