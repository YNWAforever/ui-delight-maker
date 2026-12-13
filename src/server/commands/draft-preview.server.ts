import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
export function previewKey(key: string, parts: string[]) {
  return createHmac("sha256", Buffer.from(key, "hex")).update(JSON.stringify(parts)).digest();
}
export function sealPreview(key: Buffer, input: object) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key, iv);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(input), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64url");
}
export function openPreview(key: Buffer, sealed: string): unknown {
  const b = Buffer.from(sealed, "base64url"),
    cipher = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
  cipher.setAuthTag(b.subarray(12, 28));
  const raw = Buffer.concat([cipher.update(b.subarray(28)), cipher.final()]);
  return JSON.parse(raw.toString("utf8"));
}
