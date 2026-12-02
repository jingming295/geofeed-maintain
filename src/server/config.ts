import "server-only";

import { feedStorageRoot } from "@/infra/feed-store/root";

export interface ServerConfig {
  sessionSecret: string;
  feedStorageDir: string;
}

let cached: ServerConfig | undefined;

/**
 * 懒加载配置：只在运行期读取，避免 `next build` 因缺少环境变量失败。
 */
export function getConfig(): ServerConfig {
  if (cached) return cached;

  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      "[config] SESSION_SECRET is required and must be at least 32 characters. " +
        "Generate one with: openssl rand -base64 48",
    );
  }

  cached = {
    sessionSecret: secret,
    // Immutable published versions live apart from the legacy SQLite-era tree,
    // so a takedown in one cannot touch the other. The rule itself is shared
    // with the worker (`src/infra/feed-store/root.ts`) so the two cannot drift.
    feedStorageDir: feedStorageRoot(),
  };

  return cached;
}
