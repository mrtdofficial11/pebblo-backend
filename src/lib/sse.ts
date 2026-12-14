import type { FastifyReply } from "fastify";

/**
 * Server-sent events on a Fastify reply. Nothing is written until the first event, so errors thrown
 * before that still go through the normal JSON error handler. `signal` aborts when the client leaves.
 */
export function sse(reply: FastifyReply) {
  const ctrl = new AbortController();
  let started = false;
  let finished = false;
  return {
    signal: ctrl.signal,
    get started() {
      return started;
    },
    send(event: string, data: unknown) {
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
    },
    end() {
      finished = true;
      if (started) reply.raw.end();
    },
  };
}
