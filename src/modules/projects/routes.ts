import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { PROJECT_SOURCES } from "../../db/schema/projects.ts";
import { authOf, requireAuth, requireRole } from "../../plugins/auth.ts";
import * as projects from "./service.ts";

const idParams = z.object({ id: z.string().min(3).max(64) });
const name = z.string().trim().min(1, "Enter a name.").max(80);
const startedFrom = z.object({
  kind: z.enum(["screenshot", "figma"]),
  fileName: z.string().max(200),
  prompt: z.string().max(4000).optional(),
  /** Small data-URL preview; the full upload goes to file storage later. */
  image: z.string().max(400_000).optional(),
  link: z.url().max(500).optional(),
});
const createBody = z.object({
  name: name.optional(),
  templateId: z.string().max(64).optional(),
  prompt: z.string().max(4000).optional(),
  platform: z.enum(["web", "pwa"]).optional(),
  source: z.enum(PROJECT_SOURCES).optional(),
  startedFrom: startedFrom.optional(),
  planFirst: z.boolean().optional(),
});
const updateBody = z
  .object({
    name: name.optional(),
    status: z.enum(["draft", "live", "needs_attention"]).optional(),
    liveUrl: z.url().max(300).nullable().optional(),
    github: z.object({ repo: z.string().max(200), sync: z.enum(["synced", "ahead", "behind"]) }).optional(),
    supabase: z.object({ projectRef: z.string().max(100), connected: z.boolean() }).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "Send at least one field to change.");

export async function projectRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { db } = app.ctx;
  const editor = requireRole("editor");

  r.get("/projects", { preHandler: requireAuth }, async (req) => projects.list(db, authOf(req).workspaceId));

  r.post("/projects", { preHandler: editor, schema: { body: createBody } }, async (req, reply) => {
    const a = authOf(req);
    const { planFirst: _ignored, ...input } = req.body;
    return reply.status(201).send(await projects.create(db, a.workspaceId, a.user.id, input));
  });

  r.get("/projects/:id", { preHandler: requireAuth, schema: { params: idParams } }, async (req) =>
    projects.projectDto(await projects.get(db, authOf(req).workspaceId, req.params.id)),
  );

  r.patch("/projects/:id", { preHandler: editor, schema: { params: idParams, body: updateBody } }, async (req) =>
    projects.update(db, authOf(req).workspaceId, req.params.id, req.body),
  );

  r.post("/projects/:id/duplicate", { preHandler: editor, schema: { params: idParams } }, async (req, reply) => {
    const a = authOf(req);
    return reply.status(201).send(await projects.duplicate(db, a.workspaceId, a.user.id, req.params.id));
  });

  r.delete("/projects/:id", { preHandler: editor, schema: { params: idParams } }, async (req, reply) => {
    await projects.remove(db, authOf(req).workspaceId, req.params.id);
    return reply.status(204).send();
  });

  r.get("/prompts/recent", { preHandler: requireAuth }, async (req) => projects.recentPrompts(db, authOf(req).user.id));
  r.get("/activity", { preHandler: requireAuth }, async (req) => projects.recentActivity(db, authOf(req).workspaceId));
}
