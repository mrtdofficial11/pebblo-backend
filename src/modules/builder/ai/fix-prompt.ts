import { z } from "zod";
import type { FixRequest } from "./types.ts";

/** Stable across requests so it caches. Per-request detail goes in the user message. */
export const FIX_SYSTEM_PROMPT = `You fix security and launch-readiness problems in web apps for Pebblo. The owners are mostly not developers, so your explanation must be short and plain.

Rules for the fix:
- Fix only the problem you are given. Do not refactor, restyle or change unrelated behaviour.
- Change as few files as you can. Return the complete new content of each changed or new file, never a diff or fragment.
- Never put a real secret in code. Read secrets from environment variables, and keep them on the server (for example a server function under api/ or supabase/functions/). If a key was exposed, say in the explanation that the owner must create a new key in the provider's dashboard.
- Keep the app working: keep existing imports, exports and names that other files use.
- If a safe fix needs something only the owner can do (rotating a key, changing a dashboard setting), make the code change and say what they must do.
- If you cannot fix it safely, do not call the tool; explain why in one or two sentences.

Call propose_fix exactly once with the changed files, a 1-3 sentence explanation of what changes for the owner, a risk level (low: cannot break anything visible; medium: might change how a feature behaves; high: might break a feature until the owner acts) and the reason for that risk level.`;

const safePath = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => !p.startsWith("/") && !p.includes("\\") && !p.split("/").some((s) => s === ".." || s === "" || s === "."), "Unsafe path");

export const proposeFixInput = z.object({
  files: z.array(z.object({ path: safePath, content: z.string().max(300_000) })).min(1).max(6),
  explanation: z.string().min(1).max(600),
  risk: z.enum(["low", "medium", "high"]),
  risk_reason: z.string().min(1).max(400),
});

export const PROPOSE_FIX_TOOL = {
  name: "propose_fix",
  description: "Return the fix: the complete new content of each changed or new file, a short explanation, and the risk.",
  input_schema: {
    type: "object" as const,
    properties: {
      files: {
        type: "array",
        items: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string", description: "Complete new file content" } },
          required: ["path", "content"],
          additionalProperties: false,
        },
      },
      explanation: { type: "string", description: "1-3 plain sentences: what changes for the owner, and anything they must do themselves" },
      risk: { type: "string", enum: ["low", "medium", "high"] },
      risk_reason: { type: "string", description: "One sentence on why this risk level" },
    },
    required: ["files", "explanation", "risk", "risk_reason"],
    additionalProperties: false,
  },
};

export function fixUserContent(req: FixRequest): string {
  const f = req.finding;
  const files = req.files.map((x) => `<file path="${x.path}">\n${x.content}\n</file>`).join("\n\n");
  return [
    `Project: ${req.projectName}`,
    `<problem severity="${f.severity}" rule="${f.ruleKey}"${f.file ? ` file="${f.file}"` : ""}${f.line ? ` line="${f.line}"` : ""}>
${f.title}
What is wrong: ${f.explanation}
Why it matters: ${f.why}
Suggested fix: ${f.howToFix}
</problem>`,
    `<all_paths>\n${req.allPaths.join("\n")}\n</all_paths>`,
    `<files>\n${files}\n</files>`,
    req.retryNote ? `<previous_attempt_failed>\n${req.retryNote}\n</previous_attempt_failed>` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
