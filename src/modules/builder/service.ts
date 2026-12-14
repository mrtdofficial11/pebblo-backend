import { eq, sql } from "drizzle-orm";
import type { Db } from "../../db/client.ts";
import { aiRuns, builderStates, projects } from "../../db/schema/index.ts";
import { notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";

/** Same rule the builder shows before sending: planning costs 1, a build 2, a long build request 3. */
/** The least a request costs: 1 credit to plan, 2 to build (3 for a long request). */
export function creditCost(text: string, mode: "plan" | "build") {
  if (mode === "plan") return 1;
  return text.trim().split(/\s+/).filter(Boolean).length > 30 ? 3 : 2;
}

export type CreditRates = { AI_TOKENS_PER_CREDIT: number; AI_OUTPUT_WEIGHT: number };
/** Roughly 4 characters per token. */
const tokensIn = (chars: number) => Math.ceil(chars / 4);

/**
 * Taken before the AI starts: the minimum, or what reading the project alone will cost if that is more.
 * Bigger projects need more credits up front, so nobody starts a request they cannot pay for.
 */
export function creditsToReserve(text: string, mode: "plan" | "build", inputChars: number, rates: CreditRates) {
  return Math.max(creditCost(text, mode), Math.ceil(tokensIn(inputChars + text.length) / rates.AI_TOKENS_PER_CREDIT));
}

/** What the request really cost, from the tokens the AI reports (never under the minimum). */
export function creditsForUsage(text: string, mode: "plan" | "build", usage: { inputTokens: number; outputTokens: number } | undefined, rates: CreditRates) {
  const min = creditCost(text, mode);
  if (!usage) return min;
  const weighted = usage.inputTokens + usage.outputTokens * rates.AI_OUTPUT_WEIGHT;
  return Math.max(min, Math.ceil(weighted / rates.AI_TOKENS_PER_CREDIT));
}

export async function getState(db: Db, projectId: string) {
  const [row] = await db.select().from(builderStates).where(eq(builderStates.projectId, projectId)).limit(1);
  if (!row) throw notFound("Builder workspace");
  return row;
}

export async function saveState(db: Db, projectId: string, userId: string, state: Record<string, unknown>) {
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .insert(builderStates)
      .values({ projectId, state, updatedBy: userId, updatedAt: now })
      .onConflictDoUpdate({
        target: builderStates.projectId,
        set: { state, updatedBy: userId, updatedAt: now, revision: sqlIncrement() },
      });
    await tx.update(projects).set({ updatedAt: now }).where(eq(projects.id, projectId));
  });
}

const sqlIncrement = () => sql`${builderStates.revision} + 1`;

export async function startRun(db: Db, v: { workspaceId: string; projectId: string; userId: string; mode: "plan" | "build"; credits: number }) {
  const id = newId("run");
  await db.insert(aiRuns).values({ id, ...v });
  return id;
}

export async function finishRun(
  db: Db,
  id: string,
  v: { status: "done" | "stopped" | "failed"; model?: string; usage?: { inputTokens: number; outputTokens: number }; error?: string; credits?: number },
) {
  await db
    .update(aiRuns)
    .set({
      status: v.status,
      finishedAt: new Date(),
      ...(v.model ? { model: v.model } : {}),
      ...(v.usage ? { inputTokens: v.usage.inputTokens, outputTokens: v.usage.outputTokens } : {}),
      ...(v.error ? { error: v.error.slice(0, 500) } : {}),
      ...(v.credits !== undefined ? { credits: v.credits } : {}),
    })
    .where(eq(aiRuns.id, id));
}
