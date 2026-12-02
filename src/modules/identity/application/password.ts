import { createHash, timingSafeEqual } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { IdentityFailure } from "../domain/policy";

export type CredentialScheme =
  "argon2id" | "legacy_double_sha256" | "argon2id_sha256";
export type Credential = {
  passwordHash: string;
  credentialScheme: CredentialScheme;
};
export const passwordOptions = {
  algorithm: 2 as const, // Argon2id; const-enum imports are incompatible with isolatedModules.
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
};
export function normalizeEmail(value: unknown): string {
  if (typeof value !== "string") throw new IdentityFailure("invalid_request");
  const email = value.trim().toLowerCase();
  if (
    email.length > 254 ||
    !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/.test(
      email,
    )
  )
    throw new IdentityFailure("invalid_request");
  return email;
}
export function validatePassword(value: unknown, fresh = true): string {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value, "utf8") > 1024 ||
    !value.isWellFormed()
  )
    throw new IdentityFailure("invalid_request");
  const length = [...value].length;
  if (length < (fresh ? 12 : 1) || (fresh && length > 128))
    throw new IdentityFailure("invalid_request");
  return value;
}
export const hashPlainPassword = (password: string) =>
  hash(password, passwordOptions);
const sha256 = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");
export async function verifyPlainPassword(
  password: string,
  credential: Credential,
): Promise<boolean> {
  const { passwordHash, credentialScheme } = credential;
  if (credentialScheme === "legacy_double_sha256") {
    const candidate = sha256(sha256(password) + "m/tK+e3N:Pdn:SIwo4CN");
    return (
      /^[a-f0-9]{64}$/.test(passwordHash) &&
      timingSafeEqual(Buffer.from(candidate), Buffer.from(passwordHash))
    );
  }
  if (
    !["argon2id", "argon2id_sha256"].includes(credentialScheme) ||
    !passwordHash.startsWith("$argon2id$")
  )
    return false;
  try {
    return await verify(
      passwordHash,
      credentialScheme === "argon2id" ? password : sha256(password),
    );
  } catch {
    return false;
  }
}
// Fixed non-secret dummy credential; unknown accounts incur the same Argon2 work.
let dummy: Promise<string> | undefined;
export async function dummyPasswordVerify(password: string): Promise<void> {
  dummy ??= hashPlainPassword("non-secret-dummy-password");
  await verify(await dummy, password);
}
