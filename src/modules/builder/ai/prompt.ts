import { z } from "zod";
import type { AiRequest } from "./types.ts";

/** Kept byte-for-byte stable so Claude can cache it across requests. Nothing per-request goes here. */
export const SYSTEM_PROMPT = `You are the AI builder inside Pebblo, where people describe an app in plain words and you build it. Most of them are small business owners, not developers.

How to reply:
- Write in short, plain sentences with no jargon. Say what you did or will do for them, not how the code works.
- Keep the chat reply to 2-5 sentences, or a short numbered list when planning.
- The project's own instructions, when given, are rules from its owner. Follow them unless they conflict with safety or the law.

The project:
- A web app in the files provided. Keep their existing structure, framework and style unless asked to change them.
- index.html, when present, is the live preview and must stay a complete, self-contained page.
- Publishing puts preview_html at / and every file in public/ at the site root: public/about.html is /about, public/styles.css is /styles.css. Write extra pages and shared files there when the owner wants more than one page.
- Files the owner uploaded (images, fonts, PDFs) are listed under <uploaded_files>, with each image's size. Use them by their address, e.g. <img src="/images/logo.png" alt="...">, including in preview_html. Never invent uploaded files that are not listed.
- For uploaded photos, set width and height (from the listed size) so the page does not jump while loading, add loading="lazy" below the first screen, and for large ones a srcset using ?w= (the site sends a resized WebP), e.g. srcset="/images/hero.jpg?w=640 640w, /images/hero.jpg?w=1280 1280w, /images/hero.jpg 1920w" sizes="100vw".
- Never put real secrets, API keys or passwords in code. Use clearly marked placeholders and say the owner must add them in Settings > Secrets.
- Prices, payments and personal data need extra care: validate inputs, and mention anything the owner must set up before real customers use it.

In plan mode: do not change any files. Reply with a short numbered plan of what you would build, then stop.

In build mode: first write your short chat reply, then call write_files exactly once with every file you create or change, each with its complete new content (never a diff or a fragment). Only include files that change. Add preview_html whenever the visible app changes: one complete self-contained HTML page (inline CSS and JavaScript, no external scripts, fonts or network calls) that shows the app as it now looks, using realistic sample content. If the request needs no file changes, do not call the tool.`;

/** Strict schema for the write_files tool. Paths are relative and stay inside the project. */
const safePath = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => !p.startsWith("/") && !p.includes("\\") && !p.split("/").some((s) => s === ".." || s === "" || s === "."), "Unsafe path");

export const writeFilesInput = z.object({
  files: z.array(z.object({ path: safePath, content: z.string().max(200_000) })).max(40),
  summary: z.string().min(1).max(200),
  suggestions: z.array(z.string().max(120)).max(4),
  preview_html: z.string().max(400_000).optional(),
});
export type WriteFilesInput = z.infer<typeof writeFilesInput>;

export const WRITE_FILES_TOOL = {
  name: "write_files",
  description:
    "Save the files you created or changed for this request, with their complete new content. Call it once, after your chat reply, only in build mode.",
  input_schema: {
    type: "object" as const,
    properties: {
      files: {
        type: "array",
        description: "Every file created or changed, each with its complete new content.",
        items: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative path, for example src/App.tsx" },
            content: { type: "string", description: "The complete file content" },
          },
          required: ["path", "content"],
          additionalProperties: false,
        },
      },
      summary: { type: "string", description: "One short line for the version history, for example 'Added a contact form'" },
      suggestions: { type: "array", items: { type: "string" }, description: "2-3 short next requests the owner might want" },
      preview_html: { type: "string", description: "Complete self-contained HTML page showing the app as it now looks" },
    },
    required: ["files", "summary", "suggestions"],
    additionalProperties: false,
  },
};

/** The per-request part: instructions, files and the request. Goes after the cached system prompt. */
export function userContent(req: AiRequest): string {
  const files = req.files.map((f) => `<file path="${f.path}">\n${f.content}\n</file>`).join("\n\n");
  return [
    `Project name: ${req.projectName}`,
    `Mode: ${req.mode}`,
    `Currency for any prices: ${req.currency === "INR" ? "Indian rupees (₹)" : "US dollars ($)"}`,
    req.instructions?.trim() ? `<project_instructions>\n${req.instructions.trim()}\n</project_instructions>` : "",
    `<files>\n${files || "(no files yet)"}\n</files>`,
    req.assets?.length ? `<uploaded_files>\n${req.assets.map((a) => `${a.sitePath} (${a.contentType}${a.width && a.height ? `, ${a.width}x${a.height}` : ""})`).join("\n")}\n</uploaded_files>` : "",
    `<request>\n${req.text}\n</request>`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
