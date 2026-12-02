import { generateSecret, generateURI, verify } from "otplib";
import {
  encryptMail,
  decryptMail,
  readMailKeys,
  type MailKeys,
} from "../mail/crypto";
import { PostgresConfigError } from "../db/config";
import { IdentityFailure } from "../../modules/identity/domain/policy";

export type MfaKeys = MailKeys;
export function readMfaKeys(
  env: Record<string, string | undefined> = process.env,
): MfaKeys {
  try {
    return readMailKeys({
      IDENTITY_MAIL_KEY_ID: env.IDENTITY_MFA_KEY_ID,
      IDENTITY_MAIL_KEYS: env.IDENTITY_MFA_KEYS,
    });
  } catch {
    throw new PostgresConfigError(
      "IDENTITY_MFA_KEY_ID and IDENTITY_MFA_KEYS require an active key and a JSON key-id to 32-byte base64 key mapping.",
    );
  }
}
const aad = (userId: string, credentialId: string) =>
  `geofeed:identity-totp:v1:${userId}:${credentialId}`;
export function createTotp(
  keys: MfaKeys,
  userId: string,
  credentialId: string,
  email: string,
) {
  const secret = generateSecret({ length: 20 });
  return {
    ...encryptMail(keys, aad(userId, credentialId), secret),
    uri: generateURI({
      issuer: "Geofeed Maintain",
      label: email,
      secret,
      algorithm: "sha1",
      digits: 6,
      period: 30,
    }),
  };
}
export function decryptTotp(
  keys: MfaKeys,
  userId: string,
  credentialId: string,
  keyId: string,
  ciphertext: string,
): string {
  const secret = decryptMail(
    keys,
    keyId,
    aad(userId, credentialId),
    ciphertext,
  );
  if (typeof secret !== "string" || !/^[A-Z2-7]{32}$/.test(secret))
    throw new IdentityFailure("unavailable");
  return secret;
}
// The clock is supplied by the database, never by the request. Only the current
// and immediately preceding step are accepted; future tokens cannot advance it.
export async function verifyTotp(
  secret: string,
  token: unknown,
  now: Date,
  lastStep: number | null,
): Promise<number> {
  if (typeof token !== "string" || !/^[0-9]{6}$/.test(token))
    throw new IdentityFailure("unauthenticated");
  const result = await verify({
    secret,
    token,
    algorithm: "sha1",
    digits: 6,
    period: 30,
    epoch: Math.floor(now.getTime() / 1000),
    epochTolerance: [30, 0],
    ...(lastStep === null ? {} : { afterTimeStep: lastStep }),
  });
  if (!result.valid || !("timeStep" in result))
    throw new IdentityFailure("unauthenticated");
  return result.timeStep;
}
