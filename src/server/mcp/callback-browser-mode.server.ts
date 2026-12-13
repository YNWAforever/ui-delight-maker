import { createHmac } from "node:crypto";

// Browser-only signing never enables an app action, a host form or a rehearsal.
export function browserSaveKey() {
  const key = process.env.CLIENTOPS_CALLBACK_SAVE_KEY;
  const test = process.env.CLIENTOPS_CALLBACK_REHEARSAL_KEY;
  if (
    process.env.CLIENTOPS_CALLBACK_SAVES !== "true" ||
    process.env.CLIENTOPS_CALLBACK_CLICK_VERIFIED !== "browser" ||
    process.env.CLIENTOPS_CALLBACK_HOST_PROMPT !== "true" ||
    !key ||
    !test ||
    !/^[a-f0-9]{64}$/i.test(key) ||
    !/^[a-f0-9]{64}$/i.test(test) ||
    key.toLowerCase() === test.toLowerCase()
  )
    return null;
  return key;
}

// 042 stores browser reviews as card rows. A domain-separated digest distinguishes
// these from app handles. It is never sent to Grok or included in the URL.
export function browserDigest(
  key: string,
  id: string,
  owner: string,
  binding: string,
  preview: string,
) {
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update(JSON.stringify(["browser-save-v1", id, owner, binding, preview]))
    .digest("hex");
}
