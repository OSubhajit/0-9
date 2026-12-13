// Authentication primitives: OTP HMACs, bearer-token hashes, secure
// token generation, and Argon2id password hashing with one-time legacy
// hash verification/upgrade. Raw OTPs, passwords, and session tokens
// are never stored by callers of this module.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 256;

function otpSecret(): string {
  // Dedicated secret only. No fallback to ADMIN_PASSWORD/DATABASE_URL:
  // rotating either must not silently change OTP HMACs, and a leaked
  // database URL must not become the OTP key.
  const secret = process.env.AUTH_OTP_SECRET || "";
  if (!secret && process.env.NODE_ENV === "production") {
    throw new Error("AUTH_OTP_SECRET is required in production.");
  }
  return secret || "development-only-otp-secret";
}

export function hashBearerToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function actorKeyForToken(token: string): string {
  return hashBearerToken(token).slice(0, 16);
}

export function randomBearerToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

export function randomOtpCode(): string {
  // Rejection sampling avoids modulo bias in the 6-digit space.
  const limit = Math.floor(0x1_0000_0000 / 900_000) * 900_000;
  for (;;) {
    const value = randomBytes(4).readUInt32BE(0);
    if (value < limit) return String(100_000 + (value % 900_000));
  }
}

export function hashOtp(phone: string, purpose: string, code: string): string {
  return createHmac("sha256", otpSecret())
    .update(`${purpose}:${phone}:${code}`, "utf8")
    .digest("hex");
}

export function otpMatches(
  phone: string,
  purpose: string,
  code: string,
  storedHash: string,
): boolean {
  const candidate = Buffer.from(hashOtp(phone, purpose, code), "hex");
  const stored = Buffer.from(storedHash, "hex");
  return candidate.length === stored.length && timingSafeEqual(candidate, stored);
}

export function validateNewPassword(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `Password must be ${MAX_PASSWORD_LENGTH} characters or less.`;
  }
  return null;
}

export async function hashPassword(password: string): Promise<string> {
  const error = validateNewPassword(password);
  if (error) throw new Error(error);
  return Bun.password.hash(password, {
    algorithm: "argon2id",
    memoryCost: 65_536, // 64 MiB
    timeCost: 3,
  });
}

// Internal migration path only: rehash an already-verified legacy
// password exactly as entered, even if it predates the 8-character
// minimum. New/reset passwords must use hashPassword above.
export async function hashLegacyPasswordForUpgrade(password: string): Promise<string> {
  return Bun.password.hash(password, {
    algorithm: "argon2id",
    memoryCost: 65_536,
    timeCost: 3,
  });
}

function legacyHashPassword(password: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  const value = `ng-test::${password}`;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `t_${(h2 >>> 0).toString(16)}${(h1 >>> 0).toString(16)}`;
}

export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<{ ok: boolean; needsUpgrade: boolean }> {
  if (!storedHash) return { ok: false, needsUpgrade: false };
  if (storedHash.startsWith("$argon2id$")) {
    try {
      const ok = await Bun.password.verify(password, storedHash);
      return { ok, needsUpgrade: false };
    } catch {
      return { ok: false, needsUpgrade: false };
    }
  }
  if (storedHash.startsWith("t_")) {
    const candidate = Buffer.from(legacyHashPassword(password));
    const stored = Buffer.from(storedHash);
    const ok =
      candidate.length === stored.length && timingSafeEqual(candidate, stored);
    return { ok, needsUpgrade: ok };
  }
  return { ok: false, needsUpgrade: false };
}

export function constantTimeEqual(candidate: string, expected: string): boolean {
  if (!expected) return false;
  const a = createHash("sha256").update(candidate).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export function exposeTestOtp(): boolean {
  return (
    process.env.EXPOSE_TEST_OTP === "1" &&
    process.env.NODE_ENV !== "production"
  );
}
