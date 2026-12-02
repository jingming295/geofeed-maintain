import { IdentityFailure, type SessionPurpose } from "../domain/policy";
import type { IdentityTransaction } from "./store";

export type TrustedVerificationContext = {
  userId: string;
  sessionId?: string;
  purpose: SessionPurpose;
  authVersion: number;
};

export interface TrustedSessionVerifier {
  verify(
    context: TrustedVerificationContext,
    tx: IdentityTransaction,
  ): Promise<{
    passwordVerifiedAt?: Date;
    mfaVerifiedAt?: Date;
    recoveryVerifiedAt?: Date;
  }>;
}

export const denyAllVerifier: TrustedSessionVerifier = {
  async verify() {
    throw new IdentityFailure("unavailable");
  },
};
