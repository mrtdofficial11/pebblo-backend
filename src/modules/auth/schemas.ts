import { z } from "zod";

export const email = z.string().trim().toLowerCase().pipe(z.email({ message: "Enter a valid email address." })).pipe(z.string().max(254));
/** 8+ characters, matching the frontend. Long passphrases are fine; argon2 handles any length up to this cap. */
export const password = z.string().min(8, "Use at least 8 characters.").max(200, "Use 200 characters or fewer.");
export const name = z.string().trim().min(2, "Enter your name.").max(80);

export const signupBody = z.object({ name, email, password });
export const loginBody = z.object({ email, password: z.string().min(1).max(200) });
export const codeBody = z.object({ code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code.") });
export const forgotBody = z.object({ email });
export const resetBody = z.object({ token: z.string().min(20).max(200), password });
export const onboardingBody = z.object({
  goal: z.enum(["build", "import", "both"]),
  tools: z.array(z.string().max(40)).max(20),
  country: z.string().trim().min(2).max(60),
  currency: z.enum(["INR", "USD"]),
  building: z.string().trim().max(500).optional(),
});
