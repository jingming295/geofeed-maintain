import "server-only";

import { PostgresConfigError, readPostgresConfig } from "@/infra/db/config";
import {
  defaultSessionLifetimes,
  type SessionLifetimeConfig,
} from "@/modules/identity/application/service";

export type IdentityRuntimeConfig = {
  postgres: ReturnType<typeof readPostgresConfig>;
  sessionCookieName: string;
  origin: string;
  lifetimes: SessionLifetimeConfig;
};

export function readIdentityRuntimeConfig(
  env: Record<string, string | undefined> = process.env,
): IdentityRuntimeConfig {
  const origin = env.IDENTITY_ORIGIN;
  if (!origin)
    throw new PostgresConfigError(
      "IDENTITY_ORIGIN is required for identity mutations.",
    );
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new PostgresConfigError(
      "IDENTITY_ORIGIN must be an absolute HTTP(S) origin.",
    );
  }
  if (
    !/^https?:$/.test(parsed.protocol) ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password ||
    (env.NODE_ENV === "production" && parsed.protocol !== "https:")
  )
    throw new PostgresConfigError(
      "IDENTITY_ORIGIN must be an absolute HTTP(S) origin without a path.",
    );
  const restrictedSeconds = parseLifetime(
    env.IDENTITY_RESTRICTED_SESSION_SECONDS,
    defaultSessionLifetimes.restrictedSeconds,
  );
  const fullSeconds = parseLifetime(
    env.IDENTITY_FULL_SESSION_SECONDS,
    defaultSessionLifetimes.fullSeconds,
  );
  return {
    postgres: readPostgresConfig(env),
    sessionCookieName: "geofeed_pg_session",
    origin: parsed.origin,
    lifetimes: { restrictedSeconds, fullSeconds },
  };
}

function parseLifetime(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 7 * 24 * 60 * 60)
    throw new PostgresConfigError(
      "Identity session lifetime must be a positive number of seconds within seven days.",
    );
  return parsed;
}
