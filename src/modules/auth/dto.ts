import { eq } from "drizzle-orm";
import type { Db } from "../../db/client.ts";
import { subscriptions } from "../../db/schema/index.ts";
import type { UserRow } from "../../plugins/context.ts";

/** The `User` shape the frontend expects (pebblo-frontend/src/types/index.ts). */
export async function userDto(db: Db, user: UserRow, workspaceId: string, staffEmails: string[] = []) {
  const [sub] = await db.select({ plan: subscriptions.plan }).from(subscriptions).where(eq(subscriptions.workspaceId, workspaceId)).limit(1);
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    emailVerified: user.emailVerified,
    plan: sub?.plan ?? "free",
    currency: user.currency,
    workspaceId,
    ...(isStaff(user, staffEmails) ? { staff: true } : {}),
    ...(user.onboarding ? { onboarding: { goal: user.onboarding.goal, tools: user.onboarding.tools, country: user.onboarding.country } } : {}),
  };
}

/** May post incidents on the status page: listed in STAFF_EMAILS, with a verified email. */
export const isStaff = (user: Pick<UserRow, "email" | "emailVerified">, staffEmails: string[]) =>
  user.emailVerified && staffEmails.includes(user.email.toLowerCase());
