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

const switchChoiceKeys = new Set([
  " ",
  "Enter",
  "Home",
  "End",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
]);

/** Keys that move or activate a choice in the segmented control. */
export function isSwitchChoiceKey(key: string): boolean {
  return switchChoiceKeys.has(key);
}

/**
 * Reconciles refreshed server state with local display state. Only a genuinely
 * different `loaded.enabled` clears a prior status message; an unchanged
 * refresh (such as after an HTTP 400 rejection) keeps the error visible.
 */
export function syncLoadedSwitch(
  current: { saved: boolean; status: string },
  loaded: { enabled: boolean },
): { saved: boolean; status: string } {
  if (loaded.enabled !== current.saved)
    return { saved: loaded.enabled, status: "" };
  return current;
}

export type SwitchGate = {
  isBusy(): boolean;
  run(task: () => Promise<void>): Promise<boolean>;
};

/**
 * Single-flight mutex for switch writes: overlapping triggers while a POST is
 * in flight are dropped instead of racing out of order, and `finally` always
 * unlocks even on unexpected throws.
 */
export function createSwitchGate(): SwitchGate {
  let busy = false;
  return {
    isBusy: () => busy,
    async run(task) {
      if (busy) return false;
      busy = true;
      try {
        await task();
        return true;
      } finally {
        busy = false;
      }
    },
  };
}
