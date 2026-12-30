import { createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto";
import { LatchError } from "./errors.ts";

const PREFIX = "burnlatch_owner_";
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

export interface OwnerSigner {
  readonly publicKey: string;
  sign(message: string): string;
}

export const generateOwnerKey = (): string => PREFIX + randomBytes(32).toString("base64url");

export function ownerSigner(ownerKey: string): OwnerSigner {
  const text = ownerKey.trim();
  const seed = Buffer.from(text.slice(PREFIX.length), "base64url");
  if (!text.startsWith(PREFIX) || seed.length !== 32 || seed.toString("base64url") !== text.slice(PREFIX.length)) {
    throw new LatchError("WRONG_OWNER_KEY", `That is not an owner key. Owner keys start with ${PREFIX}`);
  }
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: "der", type: "pkcs8" });
  return {
    publicKey: createPublicKey(key).export({ format: "jwk" }).x!,
    sign: (message) => sign(null, Buffer.from(message), key).toString("base64url"),
  };
}

export type SignatureCheck = (message: string, signature: string) => boolean;

export function signatureCheck(publicKey: string): SignatureCheck {
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
  return (message, signature) => verify(null, Buffer.from(message), key, Buffer.from(signature, "base64url"));
}
