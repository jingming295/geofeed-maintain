import { randomUUID } from "node:crypto";
import type { IdentityTransaction } from "../../modules/identity/ports/store";
import {
  createOpaqueToken,
  digestToken,
} from "../../modules/identity/application/service";
import { encryptMail, mailAAD, type MailKeys } from "../mail/crypto";

/**
 * `mfa_reset_notice` is deliberately inert. The worker's claim, delivery and
 * sweep all join `identity_tokens`, so the notice needs a purpose row; no
 * endpoint accepts this one and the plaintext token is never written into the
 * mail, so a leaked notice cannot become authority.
 */
export type TokenPurpose =
  "verify_email" | "reset_password" | "mfa_reset_notice";

/** The token and mail payload need identity and session version only. */
export type TokenRecipient = {
  id: string;
  email: string;
  authVersion: number;
};

export type TokenMail = { keys: MailKeys; origin: string };

/**
 * Queues one single-use token and its encrypted outbox row inside the caller's
 * transaction. Verification and the reset notice expire after 24 hours; reset
 * after 30 minutes. The plaintext token exists only in the queued ciphertext,
 * never on disk, and the notice does not carry it at all.
 */
export async function enqueueIdentityToken(
  tx: IdentityTransaction,
  user: TokenRecipient,
  purpose: TokenPurpose,
  mail: TokenMail,
): Promise<void> {
  const token = createOpaqueToken(),
    tokenId = randomUUID(),
    mailId = randomUUID();
  const {
    rows: [row],
  } = await tx.query<{ expires: Date }>(
    `INSERT INTO identity_tokens(id,user_id,purpose,token_digest,auth_version,expires_at)
       VALUES($1,$2,$3,$4,$5,clock_timestamp()+$6::interval) RETURNING expires_at AS expires`,
    [
      tokenId,
      user.id,
      purpose,
      digestToken(token),
      user.authVersion,
      purpose === "reset_password" ? "30 minutes" : "24 hours",
    ],
  );
  const payload =
    purpose === "mfa_reset_notice"
      ? {
          to: user.email,
          subject: "Your two-step verification was reset",
          text: `An administrator reset the two-step verification on this account after verifying your identity.\nAll authenticator apps, passkeys, recovery codes and sessions were removed, and you have been signed out everywhere.\nTo use the account again, sign in with your password and set up a new authenticator or passkey. If this account is disabled, still awaiting email verification or closed, signing in is not possible yet: contact your service operator to have access restored first.\nThis notice contains no link and expires at ${row.expires.toISOString()}.\nIf you did not ask for this reset, reply to your service operator immediately.`,
        }
      : {
          to: user.email,
          subject:
            purpose === "verify_email"
              ? "Verify your email"
              : "Reset your password",
          text: `Open this link and explicitly confirm the action:\n${mail.origin}/identity/login?mode=${
            purpose === "verify_email" ? "verify-email" : "reset-password"
          }#token=${token}\nExpires: ${row.expires.toISOString()}\nIf you did not request this, ignore this email.`,
        };
  const encrypted = encryptMail(mail.keys, mailAAD(mailId, tokenId), payload);
  await tx.query(
    "INSERT INTO mail_outbox(id,token_id,key_id,ciphertext,expires_at) VALUES($1,$2,$3,$4,$5)",
    [mailId, tokenId, encrypted.keyId, encrypted.ciphertext, row.expires],
  );
}
