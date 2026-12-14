import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { authOf, requireAuth } from "../../plugins/auth.ts";
import * as support from "./service.ts";

const pre = { preHandler: requireAuth };

export async function supportRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const ctx = app.ctx;

  r.post(
    "/support/tickets",
    {
      ...pre,
      config: { rateLimit: { max: 5, timeWindow: "10 minutes" } },
      schema: {
        body: z.object({
          subject: z.string().trim().min(3, "Add a short subject.").max(200),
          message: z.string().trim().min(10, "Tell us a little more.").max(10_000),
          attachmentIds: z.array(z.string().max(64)).max(5).default([]),
          page: z.string().max(300).optional(),
        }),
      },
    },
    async (req, reply) => {
      const a = authOf(req);
      return reply.status(201).send(await support.createTicket(ctx, { user: a.user, workspaceId: a.workspaceId }, req.body));
    },
  );

  r.delete("/support/attachments/:id", { ...pre, schema: { params: z.object({ id: z.string().max(64) }) } }, async (req, reply) => {
    await support.removeAttachment(ctx, authOf(req).user.id, req.params.id);
    return reply.status(204).send();
  });

  r.post(
    "/help/articles/:id/feedback",
    { ...pre, config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { params: z.object({ id: z.string().regex(/^[\w-]{1,80}$/) }), body: z.object({ helpful: z.boolean() }) } },
    async (req, reply) => {
      await support.articleFeedback(ctx, authOf(req).user.id, req.params.id, req.body.helpful);
      return reply.status(204).send();
    },
  );

  // Attachments send the file's raw bytes, with its name in the query string.
  await app.register(async (upload) => {
    upload.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: support.MAX_ATTACHMENT_BYTES + 1024 }, (_req, body, done) => done(null, body));
    upload.withTypeProvider<ZodTypeProvider>().put(
      "/support/attachments",
      { ...pre, config: { rateLimit: { max: 20, timeWindow: "10 minutes" } }, schema: { querystring: z.object({ name: z.string().min(1).max(200) }) } },
      async (req, reply) => reply.status(201).send(await support.uploadAttachment(ctx, authOf(req).user.id, req.query.name, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0))),
    );
  });
}
