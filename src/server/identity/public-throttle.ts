// The anonymous read budget (red-team E1-F5): the public dictionary and feed
// endpoints share one `public:read:<source>` bucket, 600 per shared window per
// source. In trusted-ingress mode the source is the edge-supplied client IP,
// so a flood is throttled per origin; in shared mode every caller counts into
// the same bucket — either way far above any legitimate RIR-scale polling of
// a geofeed, and one deny misses no honest reader (the window rolls every 15
// minutes). Health is deliberately outside this gate: it carries no data and
// is the deploy's own probe, which must never be throttled.
import "server-only";
import { isIP } from "node:net";
import {
  countBuckets,
  hashBucketPart,
  RateLimitFailure,
} from "@/infra/db/rate-limit";
import { logLine } from "@/infra/logging/redact";
import { getPool } from "@/server/identity/runtime";
import { readSourceConfig, rateLimitedResponse } from "./password-http";

/**
 * Counts this anonymous read against the shared public budget. Returns `null`
 * when the read may proceed, or the 429 response to answer with — reusing the
 * identity surface's exact rate-limit shape (Retry-After, generic body), so a
 * public 429 teaches nothing about the identity stack. Any non-throttle
 * failure propagates to the caller's own handler.
 */
export async function publicReadGate(
  request: Request,
): Promise<Response | null> {
  // The public read budget is per source, but an anonymous public read never
  // refuses a caller for its source: a missing or malformed edge header (a
  // direct loopback probe, a misconfigured hop) falls back to one shared
  // bucket instead of a 403 — the dictionary and the feed are public, and the
  // gate exists to stop floods, not to teach anyone the identity stack's
  // source rules. This mirrors `requestSource`'s shape but never throws.
  const config = readSourceConfig();
  let source = "public-unknown-source";
  if (config.mode === "trusted-ingress") {
    const value = request.headers.get(config.header);
    if (value && value === value.trim() && isIP(value))
      source =
        isIP(value) === 6
          ? new URL(`http://[${value}]/`).hostname.toLowerCase()
          : value;
  }
  try {
    await countBuckets(getPool(), [
      { key: `public:read:${hashBucketPart(source)}`, limit: 600 },
    ]);
    return null;
  } catch (error) {
    if (!(error instanceof RateLimitFailure)) throw error;
    console.warn(
      logLine("public", "rate_limited", {
        endpoint: "read",
        buckets: [...error.buckets],
        retryAfterSeconds: Math.max(1, Math.ceil(error.retryAfterSeconds)),
      }),
    );
    return rateLimitedResponse(error);
  }
}
