import { createHash } from "node:crypto";
// The isolated UAT project has its own Vercel production target. Never register
// this schedule on a preview or the customer-facing ClientOps project.
export function nativeCrons(env) {
  const id = env.CLIENTOPS_OPS_OWNER_IDS ?? "";
  if (
    env.CLIENTOPS_NATIVE_OPS !== "true" ||
    !/^[a-zA-Z0-9_-]{32,}$/.test(env.CRON_SECRET ?? "") ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) ||
    createHash("sha256").update(id).digest("hex") !== env.CLIENTOPS_OPS_OWNER_SHA256 ||
    env.VERCEL_PROJECT_ID !== "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ" ||
    env.VERCEL_ENV !== "production" ||
    env.APP_BASE_URL !== "https://clientops-uat-20260930.vercel.app" ||
    env.CLIENTOPS_OPS_SCHEDULE !== "true"
  )
    return [];
  return [{ path: "/api/native-ops/tick", schedule: "* * * * *" }];
}
