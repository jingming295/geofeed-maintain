import { isIP } from "node:net";
import {
  generateRegistrationOptions,
  generateAuthenticationOptions,
  verifyRegistrationResponse,
  verifyAuthenticationResponse,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
} from "@simplewebauthn/server";
import { IdentityFailure } from "../../modules/identity/domain/policy";

export type PasskeyConfig = { rpId: string; origin: string };
export function readPasskeyConfig(
  env: Record<string, string | undefined> = process.env,
): PasskeyConfig {
  const rpId = env.IDENTITY_PASSKEY_RP_ID ?? "";
  const origin = env.IDENTITY_ORIGIN ?? "";
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    !["https:", "http:"].includes(url.protocol) ||
    (env.NODE_ENV === "production" && url.protocol !== "https:") ||
    (url.protocol === "http:" && url.hostname !== "localhost") ||
    !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(rpId) ||
    isIP(rpId) ||
    (url.hostname !== rpId && !url.hostname.endsWith(`.${rpId}`)) ||
    (!rpId.includes(".") && rpId !== "localhost")
  )
    throw new Error("Invalid Passkey configuration");
  return { rpId, origin };
}
export type Passkey = {
  id: string;
  public_key: string;
  counter: string;
  backup_eligible: boolean;
  backed_up: boolean;
};
const deny = (): never => {
  throw new IdentityFailure("unauthenticated");
};
function response(
  value: unknown,
): RegistrationResponseJSON & AuthenticationResponseJSON {
  if (!value || typeof value !== "object") deny();
  const v = value as RegistrationResponseJSON & AuthenticationResponseJSON;
  if (
    typeof v.id !== "string" ||
    !/^[A-Za-z0-9_-]{1,2048}$/.test(v.id) ||
    Buffer.from(v.id, "base64url").toString("base64url") !== v.id ||
    v.rawId !== v.id ||
    v.type !== "public-key" ||
    !v.response
  )
    deny();
  return v;
}
/**
 * Setup's registration options. A passkey replace registers its new passkey
 * with exactly these — the same user handle and no `excludeCredentials` — so
 * the device holding the old passkey can create the replacement.
 */
export function registrationOptions(
  config: PasskeyConfig,
  user: { id: string; email: string },
) {
  return generateRegistrationOptions({
    rpID: config.rpId,
    rpName: "Geofeed Maintain",
    userID: new TextEncoder().encode(user.id),
    userName: user.email,
    attestationType: "none",
    authenticatorSelection: {
      residentKey: "preferred",
      userVerification: "required",
    },
    supportedAlgorithmIDs: [-7, -257],
  });
}
export function passkeyOptions(
  config: PasskeyConfig,
  user: { id: string; email: string },
  credential?: Passkey,
) {
  return credential
    ? generateAuthenticationOptions({
        rpID: config.rpId,
        userVerification: "required",
        allowCredentials: [{ id: credential.id }],
      })
    : registrationOptions(config, user);
}
export async function verifyPasskey(
  config: PasskeyConfig,
  challenge: string,
  userId: string,
  input: unknown,
  credential?: Passkey,
) {
  try {
    const v = response(input);
    if (!credential) {
      const result = await verifyRegistrationResponse({
        response: v,
        expectedChallenge: challenge,
        expectedOrigin: config.origin,
        expectedRPID: config.rpId,
        requireUserVerification: true,
      });
      if (!result.verified || !result.registrationInfo) deny();
      const info = result.registrationInfo!;
      if (info.credential.id !== v.id || info.credential.id !== v.rawId) deny();
      return {
        id: info.credential.id,
        publicKey: Buffer.from(info.credential.publicKey).toString("base64url"),
        counter: info.credential.counter,
        backupEligible: info.credentialDeviceType === "multiDevice",
        backedUp: info.credentialBackedUp,
      };
    }
    if (v.id !== credential.id) deny();
    const handle = v.response.userHandle;
    if (handle != null && handle !== Buffer.from(userId).toString("base64url"))
      deny();
    const result = await verifyAuthenticationResponse({
      response: v,
      expectedChallenge: challenge,
      expectedOrigin: config.origin,
      expectedRPID: config.rpId,
      requireUserVerification: true,
      credential: {
        id: credential.id,
        publicKey: new Uint8Array(
          Buffer.from(credential.public_key, "base64url"),
        ),
        counter: Number(credential.counter),
      },
    });
    if (
      !result.verified ||
      (result.authenticationInfo.credentialDeviceType === "multiDevice") !==
        credential.backup_eligible
    )
      deny();
    return {
      id: credential.id,
      publicKey: credential.public_key,
      counter: result.authenticationInfo.newCounter,
      backupEligible: credential.backup_eligible,
      backedUp: result.authenticationInfo.credentialBackedUp,
    };
  } catch {
    return deny();
  }
}
