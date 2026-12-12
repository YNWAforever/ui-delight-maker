import { nativeOpsEnabled } from "./native-ops";
type Environment = Record<string, string | undefined>;
// Pausing the dashboard must not restore a webhook or permit late callbacks.
export function legacyWorkflowsRetired(env: Environment = process.env) {
  return (
    env.CLIENTOPS_NATIVE_CUTOVER === "true" &&
    env.VERCEL_PROJECT_ID === "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ" &&
    env.VERCEL_ENV === "production"
  );
}
export function nativeCutover(env: Environment = process.env) {
  return legacyWorkflowsRetired(env) && nativeOpsEnabled(env);
}
