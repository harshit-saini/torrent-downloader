import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";

const COOKIE = "session";
const LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const MIN_PASSWORD_LENGTH = 12;

/** Explains what is missing from the environment, or returns null. */
export function configError(): string | null {
  const missing = ["API_URL", "API_KEY", "APP_PASSWORD"].filter((name) => !process.env[name]);
  if (missing.length) {
    return `Set ${missing.join(", ")} in the project's environment variables, then redeploy.`;
  }
  if (process.env.APP_PASSWORD!.length < MIN_PASSWORD_LENGTH) {
    return `APP_PASSWORD must have at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  return null;
}

function sameSecret(a: string, b: string) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function isPassword(attempt: string) {
  return configError() === null && sameSecret(attempt, process.env.APP_PASSWORD!);
}

// Signing with the password means that changing it signs everyone out.
function sign(expires: string) {
  return createHmac("sha256", process.env.APP_PASSWORD!).update(`session:${expires}`).digest("hex");
}

export function createToken(now = Date.now()) {
  const expires = String(Math.floor(now / 1000) + LIFETIME_SECONDS);
  return `${expires}.${sign(expires)}`;
}

export function isValidToken(token: string | undefined, now = Date.now()) {
  if (!token || configError()) return false;
  const [expires, signature] = token.split(".");
  if (!expires || !signature || !sameSecret(signature, sign(expires))) return false;
  return Number(expires) > now / 1000;
}

export async function isSignedIn() {
  return isValidToken((await cookies()).get(COOKIE)?.value);
}

export async function startSession() {
  (await cookies()).set(COOKIE, createToken(), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: LIFETIME_SECONDS,
  });
}

export async function endSession() {
  (await cookies()).delete(COOKIE);
}
