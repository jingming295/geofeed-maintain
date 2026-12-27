import type { ApiCall } from "@/lib/client/api";

/*
 * Epic 11: every word the Public pages section of `/admin/settings` can say,
 * and how it reads the server's answers (DESIGN.md "Components · Settings
 * page"). Pure, so the words can be checked without a browser; the section
 * draws them.
 */

/** The section's label, and the switch's name. */
export const publicPagesName = "Public pages";

export const publicPagesRow =
  "Show the home page, guides, privacy notice and terms to everyone.";

/** What visitors get while the switch stands like this. */
export const publicPagesNote = (on: boolean): string =>
  on
    ? "Anyone can read them, and search engines can list them. You’re signed in, so the home page sends you to the app; use a private window to see it."
    : "Visitors to the home page go straight to sign in.";

export const switchFailed = "Couldn’t change it. Nothing changed.";
export const switchUnknown =
  "Couldn’t tell whether it changed. Reload to check.";

export type SwitchReply =
  | { kind: "saved"; enabled: boolean }
  | { kind: "failed" }
  | { kind: "unknown" };

/**
 * What became of one click. Only the server's own word counts as changed. No
 * answer, or one that cannot be read, may hide a change that went through; a
 * 429 never ran, whoever sent it.
 */
export function readSwitchReply(reply: ApiCall | null): SwitchReply {
  if (reply?.status === 429) return { kind: "failed" };
  if (!reply || reply.result === null) return { kind: "unknown" };
  if (reply.status !== 200) return { kind: "failed" };
  const data = reply.result.code === 0 ? reply.result.data : null;
  const enabled =
    data !== null && typeof data === "object" && "enabled" in data
      ? data.enabled
      : null;
  return typeof enabled === "boolean"
    ? { kind: "saved", enabled }
    : { kind: "unknown" };
}
