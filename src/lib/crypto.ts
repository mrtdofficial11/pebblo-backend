import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** Signs short strings (e.g. unsubscribe links) with a key derived from ENCRYPTION_KEY. */
export function signer(keyBase64: string | undefined, purpose: string) {
  const key = createHash("sha256").update(`${purpose}:`).update(keyBase64 ? Buffer.from(keyBase64, "base64") : "shipready-dev-only-key").digest();
  const mac = (data: string) => createHmac("sha256", key).update(data).digest("base64url").slice(0, 32);
  return {
    sign: (data: string) => `${Buffer.from(data).toString("base64url")}.${mac(data)}`,
    /** The signed data, or null if the token was changed. */
    verify(token: string): string | null {
      const [body, sig] = token.split(".");
      if (!body || !sig) return null;
      const data = Buffer.from(body, "base64url").toString("utf8");
      const want = Buffer.from(mac(data));
      const got = Buffer.from(sig);
      return want.length === got.length && timingSafeEqual(want, got) ? data : null;
    },
  };
}

/** AES-256-GCM. Output: base64 of iv (12) + tag (16) + ciphertext. */
export function secretBox(keyBase64: string | undefined) {
  // Only dev and tests get here without a key (production refuses to start).
  const key = keyBase64 ? Buffer.from(keyBase64, "base64") : createHash("sha256").update("shipready-dev-only-key").digest();
  return {
    seal(plain: string): string {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
    },
    open(sealed: string): string {
      const buf = Buffer.from(sealed, "base64");
      const d = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
    },
  };
}
