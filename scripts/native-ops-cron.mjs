// The isolated UAT project has its own Vercel production target. Never register
// this schedule on a preview or the customer-facing ClientOps project.
export function nativeCrons(env) {
  if (
    env.VERCEL_PROJECT_ID !== "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ" ||
    env.VERCEL_ENV !== "production" ||
    env.APP_BASE_URL !== "https://clientops-uat-20260930.vercel.app" ||
    env.CLIENTOPS_OPS_SCHEDULE !== "true"
  )
    return [];
  return [{ path: "/api/native-ops/tick", schedule: "* * * * *" }];
}
