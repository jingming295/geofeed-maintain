import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { PostgresConfigError } from "../db/config";

export type MailKeys = { active: string; keys: Record<string, Buffer> };
export function readMailKeys(
  env: Record<string, string | undefined> = process.env,
): MailKeys {
  try {
    const active = env.IDENTITY_MAIL_KEY_ID ?? "";
    const values = JSON.parse(env.IDENTITY_MAIL_KEYS ?? "{}");
    if (!values || typeof values !== "object" || Array.isArray(values))
      throw new Error();
    const keys: Record<string, Buffer> = Object.create(null);
    for (const [id, value] of Object.entries(values)) {
      if (!/^[a-zA-Z0-9_-]{1,40}$/.test(id) || typeof value !== "string")
        throw new Error();
      const key = Buffer.from(value, "base64");
      if (key.length !== 32 || key.toString("base64") !== value)
        throw new Error();
      keys[id] = key;
    }
    if (!keys[active]) throw new Error();
    return { active, keys };
  } catch {
    throw new PostgresConfigError(
      "IDENTITY_MAIL_KEY_ID and IDENTITY_MAIL_KEYS require an active key and a JSON key-id to 32-byte base64 key mapping.",
    );
  }
}
export function encryptMail(
  keys: MailKeys,
  aad: string,
  payload: unknown,
): { keyId: string; ciphertext: string } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keys.keys[keys.active], nonce);
  cipher.setAAD(Buffer.from(`${keys.active}:${aad}`));
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  return {
    keyId: keys.active,
    ciphertext: Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString(
      "base64",
    ),
  };
}
export function decryptMail(
  keys: MailKeys,
  keyId: string,
  aad: string,
  ciphertext: string,
): unknown {
  const bytes = Buffer.from(ciphertext, "base64");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    keys.keys[keyId],
    bytes.subarray(0, 12),
  );
  decipher.setAAD(Buffer.from(`${keyId}:${aad}`));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([
      decipher.update(bytes.subarray(28)),
      decipher.final(),
    ]).toString("utf8"),
  );
}
export const mailAAD = (id: string, tokenId: string) =>
  `geofeed:identity-mail:v1:${id}:${tokenId}`;
