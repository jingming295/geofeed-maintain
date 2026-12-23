import {
  IdentityFailure,
  type IdentitySession,
  type IdentityUser,
} from "../domain/policy";
import type { SessionToken } from "../ports/store";

/*
 * `replace` and `replace_finish` are the two stages of a passkey replace (epic 9
 * story 2): `replace` proves the stored passkey (or the session's recovery
 * evidence) together with the current password, and only a successful proof
 * issues the `replace_finish` registration stage, whose completion swaps the
 * stored passkey for the new one.
 *
 * `delete` erases the account for good (ticket 10). It takes `reset`'s proof
 * under a purpose of its own, so neither proof is good for the other, and a
 * platform administrator never has it.
 */
export type MfaPurpose =
  | "setup"
  | "login"
  | "recovery"
  | "regenerate"
  | "reset"
  | "replace"
  | "replace_finish"
  | "delete";
export type MfaBegin = {
  challenge: string;
  action: MfaPurpose;
  expiresAt: string;
  uri?: string;
  recoveryCodes?: string[];
  recoveryEvidence?: boolean;
  recoveryEvidenceExpiresAt?: string;
  factorKind?: "totp" | "passkey";
  options?:
    | import("@simplewebauthn/browser").PublicKeyCredentialCreationOptionsJSON
    | import("@simplewebauthn/browser").PublicKeyCredentialRequestOptionsJSON;
};
/**
 * The registration stage a successful `replace` proof hands back: one opaque
 * challenge bound to the same user, session and auth_version for at most five
 * minutes, and setup's registration options for the device to create the new
 * passkey with.
 */
export type MfaReplaceStage = {
  challenge: string;
  action: "replace_finish";
  expiresAt: string;
  factorKind: "passkey";
  options: import("@simplewebauthn/browser").PublicKeyCredentialCreationOptionsJSON;
};
/** What `begin` may be asked for: every stage but the ones it starts itself. */
export type MfaBeginPurpose =
  "authenticate" | "recovery" | "regenerate" | "reset" | "replace" | "delete";
export type MfaEvidence = {
  code?: unknown;
  recoveryCode?: unknown;
  password?: unknown;
  response?: unknown;
};
export interface MfaService {
  actions(
    token: string,
    source: string,
  ): Promise<{
    enrollment: boolean;
    totp: boolean;
    passkey: boolean;
    management: boolean;
    recovery: boolean;
  }>;
  begin(
    token: string,
    purpose: MfaBeginPurpose,
    source: string,
  ): Promise<MfaBegin>;
  complete(
    token: string,
    challenge: unknown,
    purpose: MfaPurpose,
    evidence: MfaEvidence,
    source: string,
  ): Promise<{
    issued?: SessionToken;
    recoveryCodes?: string[];
    reset?: boolean;
    recoveryEvidence?: boolean;
    /** A successful `replace` proof: the registration stage comes next. */
    stage?: MfaReplaceStage;
    /** A completed `replace_finish`: the new passkey took the old one's place. */
    replaced?: boolean;
    /** A completed `delete`: the account and everything it owned are gone. */
    deleted?: boolean;
  }>;
}
/**
 * Nobody can say whether an erase happened: its commit got no answer, and the
 * account could not be read again afterwards. `cause` is what the commit
 * failed with. Every other failure of a `delete` means nothing was erased.
 */
export class EraseOutcomeUnknown extends Error {
  constructor(cause: unknown) {
    super("The outcome of the account's erase is unknown.", { cause });
    this.name = "EraseOutcomeUnknown";
  }
}
export function assertMfaSession(
  user: IdentityUser,
  session: IdentitySession,
  purpose: MfaPurpose | "authenticate",
): void {
  // Managing a factor — including replacing a passkey — needs a full session,
  // and so does erasing the account.
  const management =
    purpose === "regenerate" ||
    purpose === "reset" ||
    purpose === "replace" ||
    purpose === "replace_finish" ||
    purpose === "delete";
  if (
    user.status !== "active" ||
    !user.emailVerifiedAt ||
    session.purpose !== (management ? "full" : "password_verified")
  )
    throw new IdentityFailure("unauthenticated");
  // There is no way to make another administrator, so one who erased their own
  // account would leave the site without any.
  if (purpose === "delete" && user.role === "platform_admin")
    throw new IdentityFailure("forbidden");
}
export function recentPassword(date: Date | null, now: Date): Date {
  if (!date || date > now || date.getTime() < now.getTime() - 600_000)
    throw new IdentityFailure("unauthenticated");
  return date;
}
