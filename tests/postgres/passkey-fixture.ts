import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import type { MfaBegin } from "../../src/modules/identity/application/mfa";

// Actual P-256 authenticator evidence; only the test fixture holds the private key.
export function authenticator() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const jwk = publicKey.export({ format: "jwk" });
  const id = randomBytes(32);
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x!, "base64url")],
      [-3, Buffer.from(jwk.y!, "base64url")],
    ]),
  );
  return (
    begin: MfaBegin,
    userId: string,
    opts: {
      origin?: string;
      rp?: string;
      uv?: boolean;
      counter?: number;
      signature?: boolean;
      handle?: string;
      flags?: number;
      signedAttestation?: boolean;
    } = {},
  ) => {
    // A registration answers first setup and a replace's registration stage;
    // every other challenge is answered with an assertion.
    const setup =
      begin.action === "setup" || begin.action === "replace_finish";
    const client = Buffer.from(
      JSON.stringify({
        type: setup ? "webauthn.create" : "webauthn.get",
        challenge: begin.options!.challenge,
        origin: opts.origin ?? "https://identity.example.test",
        crossOrigin: false,
      }),
    );
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(opts.counter ?? (setup ? 0 : 1));
    const flags =
      opts.flags ?? 1 | (opts.uv === false ? 0 : 4) | (setup ? 64 : 0);
    let data = Buffer.concat([
      createHash("sha256")
        .update(opts.rp ?? "identity.example.test")
        .digest(),
      Buffer.from([flags]),
      counter,
    ]);
    if (setup) {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(id.length);
      data = Buffer.concat([data, Buffer.alloc(16), length, id, cose]);
    }
    const signature = sign(
      "sha256",
      Buffer.concat([data, createHash("sha256").update(client).digest()]),
      privateKey,
    );
    if (opts.signature === false) signature[signature.length - 1] ^= 1;
    return {
      id: id.toString("base64url"),
      rawId: id.toString("base64url"),
      type: "public-key",
      clientExtensionResults: {},
      response: setup
        ? {
            clientDataJSON: client.toString("base64url"),
            attestationObject: Buffer.from(
              isoCBOR.encode(
                new Map<
                  string,
                  string | Uint8Array | Map<string, number | Uint8Array>
                >([
                  ["fmt", opts.signedAttestation ? "packed" : "none"],
                  [
                    "attStmt",
                    opts.signedAttestation
                      ? new Map<string, number | Uint8Array>([
                          ["alg", -7],
                          ["sig", signature],
                        ])
                      : new Map(),
                  ],
                  ["authData", data],
                ]),
              ),
            ).toString("base64url"),
          }
        : {
            clientDataJSON: client.toString("base64url"),
            authenticatorData: data.toString("base64url"),
            signature: signature.toString("base64url"),
            userHandle:
              opts.handle ?? Buffer.from(userId).toString("base64url"),
          },
    };
  };
}
