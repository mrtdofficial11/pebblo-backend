import type { FastifyError, FastifyInstance } from "fastify";
import { hasZodFastifySchemaValidationErrors } from "fastify-type-provider-zod";
import { AppError } from "../lib/errors.ts";

/** Every error leaves as `{ error: { code, message, details? } }`. Unexpected errors never leak internals. */
export function registerErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      const fields = err.validation.map((v) => ({
        field: v.instancePath.replace(/^\//, "").replaceAll("/", "."),
        message: v.message ?? "Invalid value.",
      }));
      return reply.status(400).send({ error: { code: "validation_failed", message: "Some fields need attention.", details: fields } });
    }
    if (err.statusCode === 429) {
      return reply.status(429).send({ error: { code: "too_many_requests", message: "Too many attempts. Please wait a minute and try again." } });
    }
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: { code: err.code?.toLowerCase() ?? "bad_request", message: err.message } });
    }
    req.log.error({ err }, "Unhandled error");
    app.ctx.errors.capture(err, {
      requestId: req.id,
      method: req.method,
      route: req.routeOptions?.url,
      userId: req.auth?.user.id,
      workspaceId: req.auth?.workspaceId,
    });
    // The request ID lets support find this error in the logs.
    return reply.status(500).send({ error: { code: "internal", message: "Something went wrong on our side. Please try again.", requestId: req.id } });
  });

  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({ error: { code: "not_found", message: `No route for ${req.method} ${req.url.split("?")[0]}.` } }),
  );
}
