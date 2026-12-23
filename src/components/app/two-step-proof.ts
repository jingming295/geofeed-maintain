import {
  startAuthentication,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import { call, type ApiCall } from "@/lib/client/api";
import { tooManyAttemptsMessage } from "@/modules/shared/retry-after";

/*
 * Epic 9 story 5: the proof the account page's two two-step actions take,
 * Regenerate on the Recovery codes row and Reset on the Two-step row (DESIGN.md
 * "Components · Account page"); since story 6 also the first stage of Replace
 * on the Passkey row, and since ticket 10 Delete on the Delete account card. It
 * is exactly what the existing endpoints demand, through those endpoints,
 * unchanged (docs/identity-mfa.md operations 5–6, docs/identity-passkey.md for
 * Replace, docs/account-delete.md for Delete):
 *
 *   1. begin: `POST /api/identity/{passkey|mfa}/begin {purpose}`, on the
 *      service of the factor the account signs in with. It answers with a
 *      challenge and whether the session still holds recovery evidence (a
 *      recovery-code sign-in less than 10 minutes ago);
 *   2. the factor, unless there is evidence: the stored passkey's assertion
 *      (the device prompt) or the authenticator's 6-digit code;
 *   3. the proof call: `.../regenerate`, `.../reset`, `.../delete` or
 *      `.../replace` with the challenge, the current password and the
 *      assertion or the code.
 *
 * `prove` runs these steps for any purpose and hands back the proof call's
 * answer. For Regenerate, Reset and Delete that call completes the action, and
 * `runProof` reads its answer. For Replace it opens the registration stage,
 * which `replace-passkey.tsx` reads and runs itself.
 *
 * Only the server's answer counts. New codes are shown only when they are
 * exactly 10 well-formed, unique codes, a reset is done only on `reset: true`
 * and a delete only on `deleted: true`. A refusal says nothing changed and
 * never which check refused; a completing answer that is lost or unreadable may
 * hide a change that landed, so it says how to find out. Delete also asks whose
 * session the browser holds (`runDelete`): before it sends the proof, because
 * an old tab must never erase the account somebody signed in to since, and
 * before it words a refusal, because the account may be gone already. There is
 * no recovery-code field (decided 2026-11-13, story 9.2): a recovery code works
 * by signing in with it first.
 */

/** The factor the account signs in with: whose service proves it, and how. */
export type ProofKind = "passkey" | "totp";

/** The account-page actions whose proof call completes them. */
export type ProofAction = "regenerate" | "reset" | "delete";

/** What a proof is for: Replace's proof call opens its registration stage. */
export type ProofPurpose = ProofAction | "replace";

/** How one submit ended. */
export type ProofOutcome =
  /** The new set, to show once. */
  | { kind: "regenerated"; codes: string[] }
  /** Every session of the account has ended, this one too. */
  | { kind: "reset" }
  /** The account is erased, with everything in it. */
  | { kind: "deleted" }
  /**
   * Delete only: the browser is no longer signed in to the page's account,
   * which may be gone.
   */
  | { kind: "signed-out" }
  /** Delete only: nothing was sent, and nobody can say how the account is. */
  | { kind: "not-started" }
  /** No evidence, and the authenticator's code was left blank. */
  | { kind: "code-missing" }
  /** The device prompt was closed or refused. */
  | { kind: "prompt-closed" }
  /**
   * The identity service refused; its transaction rolled back. `begin` never
   * sees the password or the factor, so only a refused completion means they
   * did not match. `retryAfter` is a 429's `Retry-After`, when it had one.
   */
  | {
      kind: "refused";
      status: number;
      step: "begin" | "complete";
      retryAfter?: string | null;
    }
  /** The flow stopped before anything could change. */
  | { kind: "failed" }
  /** The completing answer is missing, unreadable or malformed. */
  | { kind: "lost" };

/** How a proof stopped before its proof call was sent. */
export type ProofStop = Extract<
  ProofOutcome,
  { kind: "code-missing" | "prompt-closed" | "refused" | "failed" }
>;

/** How a device prompt that did not complete stopped the proof. */
export type PromptStop = Extract<
  ProofStop,
  { kind: "prompt-closed" | "failed" }
>;

/**
 * How the proof stage ended: the proof call was sent, with its answer, or
 * null when none arrived; or the proof stopped before it.
 */
export type ProofStage = { kind: "sent"; reply: ApiCall | null } | ProofStop;

export const promptingMessage = "Confirm with your passkey…";
export const promptClosedMessage =
  "The passkey prompt was closed. Nothing changed.";
export const mismatchMessage =
  "Your password or second factor didn't match. Nothing changed.";
/** A 429's words: the minutes its `Retry-After` names, 15 without one. */
export const rateLimitedMessage = tooManyAttemptsMessage;
export const codeMissingMessage =
  "Enter the 6-digit code from your authenticator app.";
/** Claims nothing: the account may be there or not. */
export const notStartedMessage = "Couldn't start. Try again.";
export const codesShownMessage =
  "Save these 10 codes now. They won't be shown again, and your old codes no longer work.";

const failedMessages: Record<ProofAction, string> = {
  regenerate: "Couldn't regenerate your recovery codes. Nothing changed.",
  reset: "Couldn't reset two-step verification. Nothing changed.",
  delete: "Couldn't delete your account. Nothing changed.",
};

// The change may have landed: a regenerate's codes can never be shown again,
// and a reset or a delete has already signed this browser out if it did.
const lostMessages: Record<ProofAction, string> = {
  regenerate:
    "Couldn't confirm the new codes. Regenerate again to get a set you can save.",
  reset:
    "Couldn't tell whether two-step verification was reset. Reload to check.",
  delete:
    "Couldn't tell whether your account was deleted. Sign in again to check.",
};

/** The status line's words for how a submit ended. */
export function proofMessage(
  action: ProofAction,
  outcome: ProofOutcome,
): string {
  switch (outcome.kind) {
    case "regenerated":
      return codesShownMessage;
    case "reset":
    case "deleted":
    case "signed-out":
      // The browser is on its way to sign-in.
      return "";
    case "not-started":
      return notStartedMessage;
    case "code-missing":
      return codeMissingMessage;
    case "prompt-closed":
      return promptClosedMessage;
    case "refused":
      if (outcome.status === 429) return rateLimitedMessage(outcome.retryAfter);
      if (outcome.status === 401 && outcome.step === "complete")
        return mismatchMessage;
      return failedMessages[action];
    case "failed":
      return failedMessages[action];
    case "lost":
      return lostMessages[action];
  }
}

// The names each note gives the factor, as the account page's rows do.
const factorNames: Record<ProofKind, { short: string; long: string }> = {
  passkey: { short: "passkey", long: "passkey" },
  totp: { short: "authenticator", long: "authenticator app" },
};

/** Every note ends with the way through without the factor. */
export function recoveryHint(kind: ProofKind): string {
  return `Without your ${factorNames[kind].short}, sign in with a recovery code; your password is then enough once, within 10 minutes.`;
}

/** Reset's note: what goes, and that this browser signs out too. */
export function resetNote(kind: ProofKind): string {
  return `Reset removes your ${factorNames[kind].long} and recovery codes and signs out every session, this one too. Then sign in and set up a new one.`;
}

/** Delete's note: what goes, how soon the links stop, and that it is final. */
export const deleteNote =
  "This erases your account, ASN records, prefixes, cities, zipcodes and version history. Your public links stop working at once. It can't be undone.";

// How many codes one set holds, as `infra/security/recovery.ts` makes them:
// four groups of eight lowercase hex digits.
const recoveryCodeCount = 10;
const recoveryCodePattern = /^[0-9a-f]{8}(-[0-9a-f]{8}){3}$/;

/** A set worth showing: exactly 10 well-formed codes, no two alike. */
export function isRecoveryCodeSet(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length === recoveryCodeCount &&
    value.every(
      (code) => typeof code === "string" && recoveryCodePattern.test(code),
    ) &&
    new Set(value).size === recoveryCodeCount
  );
}

/** The identity service's success: its `data` object, or null. */
export function answered(
  reply: ApiCall | null,
): Record<string, unknown> | null {
  const data = reply?.result?.data;
  return reply?.status === 200 &&
    reply.result?.code === 0 &&
    data !== null &&
    typeof data === "object" &&
    !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : null;
}

/**
 * The identity service's refusal as an outcome, or null for anything else. A
 * 429 is a refusal even without a readable body: whatever answered it (the app
 * or a proxy in front of it) did not run the request.
 */
function refusedWith(
  reply: ApiCall | null,
  step: "begin" | "complete",
): Extract<ProofOutcome, { kind: "refused" }> | null {
  if (
    !reply ||
    reply.status === 200 ||
    (reply.result === null && reply.status !== 429)
  )
    return null;
  return reply.retryAfter == null
    ? { kind: "refused", status: reply.status, step }
    : {
        kind: "refused",
        status: reply.status,
        step,
        retryAfter: reply.retryAfter,
      };
}

/** What `begin` handed back, ready for the factor and the proof call. */
export type Challenge = {
  challenge: string;
  /** The session still holds recovery evidence: the password is enough. */
  evidence: boolean;
  /** The stored passkey's request options, when its prompt has to open. */
  options: PublicKeyCredentialRequestOptionsJSON | null;
};

/** Begin's answer as a challenge for `purpose`, or null when it is not one. */
export function readBegin(
  kind: ProofKind,
  purpose: ProofPurpose,
  reply: ApiCall | null,
): Challenge | null {
  const data = answered(reply);
  if (
    !data ||
    data.action !== purpose ||
    typeof data.challenge !== "string" ||
    !data.challenge
  )
    return null;
  const evidence = data.recoveryEvidence === true;
  if (kind === "totp" || evidence)
    return { challenge: data.challenge, evidence, options: null };
  const options = data.options as
    PublicKeyCredentialRequestOptionsJSON | null | undefined;
  return options &&
    typeof options === "object" &&
    typeof options.challenge === "string"
    ? { challenge: data.challenge, evidence, options }
    : null;
}

/** The completing answer as an outcome: only the server's success counts. */
export function readComplete(
  action: ProofAction,
  reply: ApiCall | null,
): ProofOutcome {
  // The one refusal that does not mean "nothing changed": the server cannot
  // tell either, because its commit was never answered.
  if (action === "delete" && reply?.result?.code === "outcome_unknown")
    return { kind: "lost" };
  const refused = refusedWith(reply, "complete");
  if (refused) return refused;
  const data = answered(reply);
  if (action === "regenerate") {
    const codes = data?.recoveryCodes;
    return isRecoveryCodeSet(codes)
      ? { kind: "regenerated", codes: [...codes] }
      : { kind: "lost" };
  }
  if (action === "delete")
    return data?.deleted === true ? { kind: "deleted" } : { kind: "lost" };
  return data?.reset === true ? { kind: "reset" } : { kind: "lost" };
}

/** A device prompt that did not complete: closed or refused, or broken. */
export function promptOutcome(error: unknown): PromptStop {
  return error instanceof Error &&
    (error.name === "NotAllowedError" || error.name === "AbortError")
    ? { kind: "prompt-closed" }
    : { kind: "failed" };
}

/**
 * `promptOutcome`, with the error kept for the browser console only: its name
 * tells a closed or refused prompt (NotAllowedError) from a configuration
 * mismatch (SecurityError).
 */
export function promptEnded(error: unknown): PromptStop {
  console.warn("[account] passkey prompt did not complete", error);
  return promptOutcome(error);
}

/** One call to the identity service of the factor the account signs in with. */
export function post(
  kind: ProofKind,
  path: string,
  body: unknown,
): Promise<ApiCall> {
  return call(
    `/api/identity/${kind === "passkey" ? "passkey" : "mfa"}/${path}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}

/**
 * The proof stage of one submit, from begin to the proof call. It never
 * throws: it ends with the proof call's answer, unread, or earlier with how it
 * stopped. `authenticate` opens the device prompt; tests pass their own.
 */
export async function prove(
  {
    kind,
    purpose,
    password,
    code = "",
    onPrompt,
    proceed,
  }: {
    kind: ProofKind;
    purpose: ProofPurpose;
    password: string;
    /** The authenticator's code as typed; a passkey account has none. */
    code?: string;
    /** Called just before the device prompt opens. */
    onPrompt?: () => void;
    /** Asked once begin has answered; false ends the proof there. */
    proceed?: () => Promise<boolean>;
  },
  authenticate: typeof startAuthentication = startAuthentication,
): Promise<ProofStage> {
  let begun: ApiCall;
  try {
    begun = await post(kind, "begin", { purpose });
  } catch {
    return { kind: "failed" };
  }
  const started = readBegin(kind, purpose, begun);
  if (!started) {
    return refusedWith(begun, "begin") ?? { kind: "failed" };
  }
  if (proceed && !(await proceed())) return { kind: "failed" };
  // Within 10 minutes of a recovery-code sign-in the session's evidence
  // stands in for the factor: no prompt opens, and a blank code is fine.
  let response: unknown;
  if (!started.evidence && kind === "totp" && !code)
    return { kind: "code-missing" };
  if (!started.evidence && started.options) {
    onPrompt?.();
    try {
      response = await authenticate({ optionsJSON: started.options });
    } catch (error) {
      return promptEnded(error);
    }
  }
  let reply: ApiCall | null;
  try {
    reply = await post(kind, purpose, {
      challenge: started.challenge,
      password,
      // A passkey challenge takes only the assertion, an authenticator's only
      // the code; with evidence the server checks neither.
      ...(response !== undefined ? { response } : {}),
      ...(kind === "totp" && code ? { code } : {}),
    });
  } catch {
    reply = null;
  }
  return { kind: "sent", reply };
}

/**
 * One submit, from begin to the completing answer. It never throws: every
 * ending is an outcome. Delete goes through `runDelete`.
 */
export async function runProof(
  {
    kind,
    action,
    password,
    code,
    onPrompt,
    proceed,
  }: {
    kind: ProofKind;
    action: ProofAction;
    password: string;
    /** The authenticator's code as typed; a passkey account has none. */
    code: string;
    /** Called just before the device prompt opens. */
    onPrompt?: () => void;
    /** Asked once begin has answered; false ends the submit there. */
    proceed?: () => Promise<boolean>;
  },
  authenticate: typeof startAuthentication = startAuthentication,
): Promise<ProofOutcome> {
  const stage = await prove(
    { kind, purpose: action, password, code, onPrompt, proceed },
    authenticate,
  );
  return stage.kind === "sent" ? readComplete(action, stage.reply) : stage;
}

/** Whether this browser is still signed in to the account the page shows. */
export type SessionState = "live" | "gone" | "unreadable";

/**
 * `GET /api/identity/session`: only a full session of `account` is still the
 * page's. The cookie is the browser's, not the tab's, so another tab can have
 * signed out of this account and in to another.
 */
export async function readSession(account: string): Promise<SessionState> {
  let reply: ApiCall;
  try {
    reply = await call("/api/identity/session");
  } catch {
    return "unreadable";
  }
  if (reply.status === 401) return "gone";
  const data = answered(reply);
  if (!data) return "unreadable";
  return data.purpose === "full" && data.userId === account ? "live" : "gone";
}

/**
 * What a Delete that did not erase the account may say. The account can be
 * gone all the same: an earlier press landed and its answer was lost, or
 * another tab deleted it. Then its session is gone too, and the page goes to
 * sign-in without a word. While nobody can read the session either, only what
 * the answers so far prove is said: a refused begin, a closed prompt and a 401
 * prove nothing about the account, any other refusal of the completing call
 * does.
 */
export function settleDelete(
  outcome: ProofOutcome,
  session: SessionState,
): ProofOutcome {
  if (session === "live") return outcome;
  if (session === "gone") return { kind: "signed-out" };
  if (outcome.kind === "failed" || outcome.kind === "prompt-closed")
    return { kind: "not-started" };
  // A 429 claims nothing about the account.
  if (outcome.kind !== "refused" || outcome.status === 429) return outcome;
  if (outcome.step === "begin") return { kind: "not-started" };
  return outcome.status === 401 ? { kind: "lost" } : outcome;
}

/**
 * One Delete submit for `account`, the one the page shows. The proof is sent
 * only while the browser is still signed in to it. The session is asked for
 * after begin, not before: the challenge is good for begin's session only, so
 * a sign-in at any moment ends in a refusal and never erases the new account.
 * An erased account and an answer that was lost stand as they are; every other
 * ending is worded only after the session was asked for again (`settleDelete`),
 * so the page never says "nothing changed" about an account that is gone.
 */
export async function runDelete(
  {
    account,
    ...input
  }: Omit<Parameters<typeof runProof>[0], "action" | "proceed"> & {
    account: string;
  },
  authenticate: typeof startAuthentication = startAuthentication,
): Promise<ProofOutcome> {
  const proceed = async () => (await readSession(account)) === "live";
  const outcome = await runProof(
    { ...input, action: "delete", proceed },
    authenticate,
  );
  return outcome.kind === "deleted" || outcome.kind === "lost"
    ? outcome
    : settleDelete(outcome, await readSession(account));
}
