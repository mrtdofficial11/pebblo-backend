import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { authOf, requireAuth, requireRole } from "../../plugins/auth.ts";
import * as sitesService from "./service.ts";
import * as assets from "./assets.ts";
import { MAX_FILE_BYTES } from "./files.ts";

const idParams = z.object({ id: z.string().min(3).max(60) });
const publishBody = z.discriminatedUnion("target", [
  z.object({ target: z.literal("subdomain"), subdomain: z.string().trim().toLowerCase().max(63) }),
  z.object({ target: z.literal("custom") }),
]);

export async function siteRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { ctx } = app;
  const editor = { preHandler: requireRole("editor") };
  const ws = (req: Parameters<typeof authOf>[0]) => authOf(req).workspaceId;

  r.get("/sites/subdomains/:name", { preHandler: requireAuth, schema: { params: z.object({ name: z.string().max(63) }), querystring: z.object({ projectId: z.string().max(60).optional() }) } }, async (req) =>
    sitesService.checkSubdomain(ctx, req.params.name.toLowerCase(), req.query.projectId),
  );
  r.get("/projects/:id/site", { preHandler: requireAuth, schema: { params: idParams } }, async (req) => sitesService.getSite(ctx, ws(req), req.params.id));
  r.post("/projects/:id/publish", { ...editor, config: { rateLimit: { max: 20, timeWindow: "1 minute" } }, schema: { params: idParams, body: publishBody } }, async (req) =>
    sitesService.publish(ctx, ws(req), authOf(req).user.id, req.params.id, req.body),
  );
  r.post("/projects/:id/unpublish", { ...editor, schema: { params: idParams } }, async (req) => sitesService.unpublish(ctx, ws(req), req.params.id));
  r.post("/projects/:id/deploys/:deployId/rollback", { ...editor, schema: { params: idParams.extend({ deployId: z.string().min(3).max(60) }) } }, async (req) =>
    sitesService.rollback(ctx, ws(req), req.params.id, req.params.deployId),
  );
  r.put("/projects/:id/domain", { ...editor, schema: { params: idParams, body: z.object({ domain: z.string().max(260) }) } }, async (req) => sitesService.setDomain(ctx, ws(req), req.params.id, req.body.domain));
  r.post("/projects/:id/domain/verify", { ...editor, config: { rateLimit: { max: 20, timeWindow: "1 minute" } }, schema: { params: idParams } }, async (req) =>
    sitesService.verifyDomain(ctx, ws(req), req.params.id),
  );
  r.delete("/projects/:id/domain", { ...editor, schema: { params: idParams } }, async (req) => sitesService.removeDomain(ctx, ws(req), req.params.id));
  r.put("/projects/:id/site/primary", { ...editor, schema: { params: idParams, body: z.object({ primary: z.enum(["subdomain", "custom"]) }) } }, async (req) =>
    sitesService.setPrimary(ctx, ws(req), req.params.id, req.body.primary),
  );

  /* ---------- Uploaded files (public/ folder) ---------- */

  const pathQuery = z.object({ path: z.string().min(8).max(200) });
  r.get("/projects/:id/assets", { preHandler: requireAuth, schema: { params: idParams } }, async (req) => assets.listAssets(ctx, ws(req), req.params.id));
  r.delete("/projects/:id/assets", { ...editor, schema: { params: idParams, querystring: pathQuery } }, async (req, reply) => {
    await assets.removeAsset(ctx, ws(req), req.params.id, req.query.path);
    return reply.status(204).send();
  });
  // Shown inside the builder's preview. Served from the API's own address, so the response is locked down:
  // an SVG opened directly cannot run scripts here.
  r.get("/projects/:id/assets/raw/*", { preHandler: requireAuth, schema: { params: idParams.extend({ "*": z.string().min(1).max(200) }) } }, async (req, reply) => {
    const a = await assets.rawAsset(ctx, ws(req), req.params.id, `public/${req.params["*"]}`);
    reply
      .header("content-security-policy", "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox")
      .header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "same-site")
      .header("cache-control", "private, max-age=60")
      .header("etag", a.etag);
    if (req.headers["if-none-match"] === a.etag) return reply.status(304).send();
    return reply.type(a.contentType).send(a.body);
  });

  // Uploads send the file's raw bytes (any content type), with the path in the query string.
  await app.register(async (upload) => {
    upload.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: MAX_FILE_BYTES + 1024 }, (_req, body, done) => done(null, body));
    upload.withTypeProvider<ZodTypeProvider>().put(
      "/projects/:id/assets",
      { ...editor, config: { rateLimit: { max: 60, timeWindow: "1 minute" } }, schema: { params: idParams, querystring: pathQuery } },
      async (req) => assets.uploadAsset(ctx, ws(req), authOf(req).user.id, req.params.id, req.query.path, Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? ""))),
    );
  });
}
