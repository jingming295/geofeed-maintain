import { randomBytes, createHash } from "node:crypto";
import type { SessionPurpose } from "../domain/policy";
import type { IdentityStore, SessionToken } from "../ports/store";
import type { TrustedSessionVerifier } from "../ports/verifier";

export type SessionLifetimeConfig = {
  restrictedSeconds: number;
  fullSeconds: number;
};

export const defaultSessionLifetimes: SessionLifetimeConfig = {
  restrictedSeconds: 10 * 60,
  fullSeconds: 48 * 60 * 60,
};

export function createOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

export function digestToken(token: string): string {
  return createHash("sha256").update(token, "ascii").digest("hex");
}

export function isStrictOpaqueToken(token: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  try {
    const decoded = Buffer.from(token, "base64url");
    return decoded.length === 32 && decoded.toString("base64url") === token;
  } catch {
    return false;
  }
}

export function lifetimeFor(
  purpose: SessionPurpose,
  config = defaultSessionLifetimes,
): number {
  return purpose === "full" ? config.fullSeconds : config.restrictedSeconds;
}

export async function issueSession(
  store: IdentityStore,
  userId: string,
  purpose: SessionPurpose,
  verifier: TrustedSessionVerifier,
): Promise<SessionToken> {
  return store.issueSession(userId, purpose, verifier);
}

export async function rotateSession(
  store: IdentityStore,
  token: string,
  purpose: SessionPurpose,
  verifier: TrustedSessionVerifier,
): Promise<SessionToken> {
  return store.rotateSession(token, purpose, verifier);
}
