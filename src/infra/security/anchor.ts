import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The server time anchor a generate click carries. It is signed so the server
 * can actually reject an old one: without a signature a caller could simply
 * claim a fresh instant, and "anchor older than its TTL" would be unenforceable.
 * The anchor is still not authority — the deadline is always computed from the
 * database's receipt time (AD-11).
 */
export type FeedAnchorSigner = {
  /** The token for one instant. Callers pass the clock they trust. */
  issue(issuedAt: Date): string;
  /** The instant a token was issued at, or `null` when it is not ours. */
  verify(token: string): Date | null;
};

const context = "feed-anchor:v1:";
const tokenPattern = /^[0-9]{1,15}\.[0-9A-Za-z_-]{16,86}$/;

export function createFeedAnchorSigner(secret: string): FeedAnchorSigner {
  if (typeof secret !== "string" || secret.length < 32)
    throw new Error(
      "A feed anchor secret of at least 32 characters is required.",
    );
  const signature = (payload: string): string =>
    createHmac("sha256", secret)
      .update(context + payload)
      .digest("base64url");
  return {
    issue(issuedAt) {
      const instant = issuedAt.getTime();
      if (!Number.isSafeInteger(instant) || instant <= 0)
        throw new Error(
          "Feed anchor instants must be positive epoch milliseconds.",
        );
      const payload = String(instant);
      return `${payload}.${signature(payload)}`;
    },
    verify(token) {
      // Bounded and alphabet-checked before any comparison, so a malformed value
      // cannot reach the HMAC with attacker-chosen length.
      if (typeof token !== "string" || !tokenPattern.test(token)) return null;
      const [payload, provided] = token.split(".");
      const expected = Buffer.from(signature(payload));
      const actual = Buffer.from(provided);
      if (expected.length !== actual.length) return null;
      if (!timingSafeEqual(expected, actual)) return null;
      const instant = Number(payload);
      return Number.isSafeInteger(instant) ? new Date(instant) : null;
    },
  };
}
