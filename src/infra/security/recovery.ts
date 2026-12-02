import { createHash, randomBytes } from "node:crypto";
import { IdentityFailure } from "../../modules/identity/domain/policy";

export function recoveryDigest(
  userId: string,
  credentialId: string,
  code: unknown,
): string {
  if (
    typeof code !== "string" ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{8}){3}$/.test(code)
  )
    throw new IdentityFailure("unauthenticated");
  return createHash("sha256")
    .update(`geofeed:recovery:v1:${userId}:${credentialId}:${code}`)
    .digest("hex");
}
// How many codes one recovery set holds. The account page counts what is left
// against it, so the two can never disagree about the size of a set.
export const recoveryCodeCount = 10;

export function createRecoveryCodes(userId: string, credentialId: string) {
  const codes = Array.from({ length: recoveryCodeCount }, () =>
    randomBytes(16).toString("hex").match(/.{8}/g)!.join("-"),
  );
  return {
    codes,
    digests: codes.map((code) => recoveryDigest(userId, credentialId, code)),
  };
}
