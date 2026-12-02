import type { Pool } from "pg";
import { PostgresMfa } from "./identity-mfa";
import type { PostgresIdentityStore } from "./identity-store";
import type { PostgresCredentials } from "./identity-credentials";
import type { MfaKeys } from "../security/totp";
import type { PasskeyConfig } from "../security/passkey";

// Shares the account lock, recovery ownership and final authority checks with TOTP.
export class PostgresPasskey extends PostgresMfa {
  constructor(
    pool: Pool,
    sessions: PostgresIdentityStore,
    keys: MfaKeys,
    limiter: Pick<PostgresCredentials, "throttle">,
    config: PasskeyConfig,
  ) {
    super(pool, sessions, keys, limiter, config, "passkey");
  }
}
