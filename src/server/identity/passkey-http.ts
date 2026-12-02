import { mfaHandlers } from "./mfa-http";

// WebAuthn responses share the 8 KiB body limit, exact Origin guard, PG limiter,
// sanitized failures, no-store responses and session-cookie handling with MFA.
// Only these routes also take a passkey replace (`replace`, `replace_finish`).
export function passkeyHandlers(
  dependencies: Parameters<typeof mfaHandlers>[0],
) {
  return mfaHandlers(dependencies, { replace: true });
}
