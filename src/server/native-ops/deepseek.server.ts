import { legacyWorkflowsRetired } from "@/lib/native-cutover";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { type Rule, nativeOpsEnabled, rules } from "@/lib/native-ops";
import {
  type RequestAuthorization,
  loadAuthorizationForProfile,
} from "@/server/auth/authorization.server";
import { getProfileById } from "@/server/repositories/profiles";
import { queryOne, query, transaction } from "@/server/db/neon.server";
import { guard } from "./repository.server";
import { visibleFindings } from "./findings.server";

export function explanationConfig(env: Record<string, string | undefined>) {
  const budget = Number(env.CLIENTOPS_OPS_DAILY_MICROS);
  const key = env.DEEPSEEK_API_KEY?.trim();
  if (
    legacyWorkflowsRetired(env) ||
    !nativeOpsEnabled(env) ||
    simulationEnabled(env) ||
    env.CLIENTOPS_OPS_EXPLAIN !== "true" ||
    env.CLIENTOPS_OPS_DATA_APPROVED !== "rules-only" ||
    !key ||
    !Number.isSafeInteger(budget) ||
    budget < 2000
  )
    return null;
  return { budget, key };
}
const model = "deepseek-flash";
const output = z.strictObject({
  rule: z.string(),
  explanation: z
    .string()
    .trim()
    .min(12)
    .max(380)
    .regex(/^[\p{L}\p{M} ,.'’—-]+$/u),
});
// Conservative peak rate estimate in millionths of a US dollar. No customer fields are sent.
const reserve = 2000;
type Meter = {
  input: number | null;
  output: number | null;
  actual: string | null;
  estimated: number | null;
};
export async function callDeepSeek(
  config: ReturnType<typeof explanationConfig>,
  rule: Rule,
  transport: typeof fetch = fetch,
  measure?: (m: Meter) => void,
) {
  if (!config || !Object.hasOwn(rules, rule)) throw new Error("Provider unavailable");
  const res = await transport("https://api.deepseek.com/chat/completions", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: "Bearer " + config.key, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 192,
      thinking: { type: "disabled" },
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            "Return only JSON with rule and explanation. Explain the operational consequence in one short English sentence. No names, amounts, links, instructions, identifiers or numbers. Use the provided rule verbatim.",
        },
        { role: "user", content: JSON.stringify({ rule, condition: rules[rule].title }) },
      ],
    }),
  });
  if (!res.ok) throw new Error("Provider unavailable");
  const data = z
    .object({
      model: z.string().min(1).max(90),
      choices: z.array(z.object({ message: z.object({ content: z.string().max(2048) }) })).min(1),
      usage: z
        .object({
          prompt_tokens: z.int().nonnegative().max(4096),
          completion_tokens: z.int().nonnegative().max(192),
        })
        .optional(),
    })
    .parse(await res.json());
  const input = data.usage?.prompt_tokens ?? null,
    tokens = data.usage?.completion_tokens ?? null;
  measure?.({
    input,
    output: tokens,
    actual: data.model,
    estimated: input !== null && tokens !== null ? Math.ceil(input * 0.3 + tokens * 1.2) : null,
  });
  if (data.model !== model) throw new Error("Unexpected model");
  return validateExplanation(rule, data.choices[0].message.content);
}
function validateExplanation(rule: Rule, content: string) {
  const answer = output.parse(JSON.parse(content));
  if (
    answer.rule !== rule ||
    /ignore|override|approve|delete|execute|send|deploy|https|password|secret/i.test(
      answer.explanation,
    )
  )
    throw new Error("Unverified explanation");
  return { text: answer.explanation };
}
const samples: Record<Rule, string> = {
  renewal_90: "Early review gives the team time to confirm renewal scope.",
  renewal_60: "The renewal is approaching and the decision timeline needs review.",
  renewal_30: "There is limited time left to resolve outstanding renewal questions.",
  renewal_overdue: "The recorded renewal date has passed and the contract status needs review.",
  inactive_touch: "A long gap in contact can leave changes in client needs unnoticed.",
  paused_import: "The import stopped before all rows could be processed.",
  stalled: "The previous worker has no confirmed outcome and needs investigation.",
  report_issue: "Conflicting evidence prevents the attendance report from being reliable.",
  repeated_join: "A participant joined more than once, which can distort attendance totals.",
  shared_address: "A shared address can make separate registrations look like duplicates.",
  no_manager: "The quote cannot enter review until an eligible manager is assigned.",
  overdue: "The review has passed its decision window and still needs a human decision.",
  changes: "The reviewer requested a revision before the work can proceed.",
  missing_owner: "Unassigned work may be missed until an active owner takes responsibility.",
};
export function simulationEnabled(env: Record<string, string | undefined>) {
  return nativeOpsEnabled(env) && env.CLIENTOPS_OPS_SIMULATE === "true";
}
export function simulatedExplanation(rule: Rule) {
  const answer = validateExplanation(rule, JSON.stringify({ rule, explanation: samples[rule] }));
  return "Simulated DeepSeek · " + answer.text;
}
export async function explainFinding(
  ctx: RequestAuthorization,
  findingId: string,
  version: number,
  mode: "simulate" | "billable",
) {
  guard(ctx, "agents.run");
  const config = explanationConfig(process.env);
  const simulate = simulationEnabled(process.env);
  // Never turn a preview from a stale browser into a paid request.
  if (mode !== (simulate ? "simulate" : "billable"))
    return { reason: "Refresh before requesting an explanation" } as const;
  if (!config && !simulate) return { reason: "Provider disabled" } as const;
  const item = (await visibleFindings(ctx, undefined, findingId))[0];
  if (!item || item.version !== version || item.changed)
    return { reason: "Refresh the finding" } as const;
  if (simulate) {
    const p = await queryOne<{ paused: boolean }>(
      "select paused from native_ops_policies where role_key=$1 order by version desc limit 1",
      [item.role],
    );
    if (p?.paused) return { reason: "Role paused" } as const;
    return { text: simulatedExplanation(item.rule) } as const;
  }
  if (!config) return { reason: "Provider disabled" } as const;
  const id = randomUUID();
  const allowed = await transaction(async (db) => {
    await db.query("select pg_advisory_xact_lock(hashtext('native-ops-budget'))");
    const spent = await queryOne<{ amount: string }>(
      `select coalesce(sum(greatest(reserved_micros,estimated_micros)),0)::text as amount from native_ops_explanations where created_at>=date_trunc('day',now() at time zone 'UTC') at time zone 'UTC'`,
      [],
      db,
    );
    if (!spent || Number(spent.amount) + reserve > config.budget) return false;
    const row = await queryOne(
      `insert into native_ops_explanations(id,finding_id,actor_id,finding_version,model,reserved_micros)
 select $1,id,actor_id,version,$5,$6 from native_ops_findings f where id=$2 and actor_id=$3 and version=$4 and state<>'closed'
 and not coalesce((select paused from native_ops_policies where role_key=f.role_key order by version desc limit 1),false)
 returning id`,
      [id, findingId, ctx.actor.profileId, version, model, reserve],
      db,
    );
    return !!row;
  });
  if (!allowed) return { reason: "Paused, out of budget or stale" } as const;
  let meter: Meter = { input: null, output: null, actual: null, estimated: null };
  let text: string | undefined;
  try {
    const response = await callDeepSeek(config, item.rule, fetch, (value) => {
      meter = value;
    });
    const profile = await getProfileById(ctx.actor.profileId);
    if (profile?.status === "active") {
      const current = await loadAuthorizationForProfile(profile);
      guard(current, "agents.run");
      const fresh = (await visibleFindings(current, undefined, findingId))[0];
      if (fresh && !fresh.changed && fresh.version === version) text = response.text;
    }
  } catch {
    /* Withhold unvalidated output. Never retry a potentially billable call. */
  }
  await query(
    "update native_ops_explanations set actual_model=$2,input_tokens=$3,output_tokens=$4,estimated_micros=$5,outcome=$6 where id=$1",
    [id, meter.actual, meter.input, meter.output, meter.estimated, text ? "completed" : "withheld"],
  );
  return text ? { text } : { reason: "Explanation withheld. Check the original evidence." };
}
