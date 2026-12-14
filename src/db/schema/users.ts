import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

export type Onboarding = { goal: "build" | "import" | "both"; tools: string[]; country: string; building?: string };
export type Appearance = { density: "comfortable" | "compact"; reducedMotion: boolean };
export type NotifyEvent = "scan_finished" | "rescan_drop" | "fix_pr" | "credits_low" | "product_news";
export type NotifyChannel = "inApp" | "email" | "whatsapp" | "slack";
export type NotificationPrefs = Record<NotifyEvent, Record<NotifyChannel, boolean>>;

const ts = (name?: string) => (name ? timestamp(name, { withTimezone: true }) : timestamp({ withTimezone: true }));

export const users = pgTable(
  "users",
  {
    id: text().primaryKey(),
    /** Stored lower-cased; unique. */
    email: text().notNull(),
    name: text().notNull(),
    /** Null for accounts that only sign in with Google or GitHub. */
    passwordHash: text(),
    emailVerified: boolean().notNull().default(false),
    currency: text({ enum: ["INR", "USD"] }).notNull().default("INR"),
    language: text({ enum: ["en", "hi"] }).notNull().default("en"),
    timeZone: text().notNull().default("Asia/Kolkata"),
    avatarUrl: text(),
    onboarding: jsonb().$type<Onboarding>(),
    appearance: jsonb().$type<Appearance>(),
    notificationPrefs: jsonb().$type<NotificationPrefs>(),
    /** Two-factor: the authenticator secret, sealed with ENCRYPTION_KEY. Set when turned on. */
    totpSecret: text(),
    /** A secret being set up (shown as a QR code) but not yet confirmed with a code. Sealed. */
    totpPending: text(),
    totpEnabledAt: ts(),
    /** The last 30-second step a code was accepted for; older and equal steps are refused, so each code works once. */
    totpLastStep: integer(),
    /** Wrong codes in a row at the sign-in step; 5 locks that step until totpLockedUntil. */
    totpFailures: integer().notNull().default(0),
    totpLockedUntil: ts(),
    /** Suspended by Pebblo: cannot sign in, and existing sessions stop working. */
    suspendedAt: ts(),
    suspendedReason: text(),
    createdAt: ts().notNull().defaultNow(),
    updatedAt: ts().notNull().defaultNow(),
  },
  (t) => [uniqueIndex("users_email_key").on(t.email)],
);

/** One row per signed-in device. The cookie holds a random token; only its SHA-256 is stored. */
export const sessions = pgTable(
  "sessions",
  {
    id: text().primaryKey(),
    userId: text().notNull().references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text().notNull(),
    device: text().notNull().default("Unknown device"),
    ip: text(),
    createdAt: ts().notNull().defaultNow(),
    lastActiveAt: ts().notNull().defaultNow(),
    expiresAt: ts().notNull(),
  },
  (t) => [uniqueIndex("sessions_token_hash_key").on(t.tokenHash), index("sessions_user_idx").on(t.userId)],
);

/** Short-lived codes for email verification and password reset. Only the hash is stored. */
export const emailTokens = pgTable(
  "email_tokens",
  {
    id: text().primaryKey(),
    userId: text().notNull().references(() => users.id, { onDelete: "cascade" }),
    kind: text({ enum: ["verify_email", "reset_password"] }).notNull(),
    codeHash: text().notNull(),
    attempts: integer().notNull().default(0),
    expiresAt: ts().notNull(),
    usedAt: ts(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index("email_tokens_user_kind_idx").on(t.userId, t.kind)],
);

export const loginEvents = pgTable(
  "login_events",
  {
    id: text().primaryKey(),
    /** Null when the email did not match an account. */
    userId: text().references(() => users.id, { onDelete: "cascade" }),
    device: text().notNull(),
    ip: text(),
    result: text({ enum: ["success", "failed"] }).notNull(),
    at: ts().notNull().defaultNow(),
  },
  (t) => [index("login_events_user_idx").on(t.userId, t.at)],
);

/** One-time codes for signing in without the authenticator app. Only hashes are stored; 10 per set. */
export const recoveryCodes = pgTable(
  "recovery_codes",
  {
    id: text().primaryKey(),
    userId: text().notNull().references(() => users.id, { onDelete: "cascade" }),
    codeHash: text().notNull(),
    usedAt: ts(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index("recovery_codes_user_idx").on(t.userId)],
);

