import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { buildReplyDraftFallback } from "../../src/lib/workflows/fallbacks";
import { replyDraftWritebackSchema } from "../../src/server/workflows/writeback-payloads.server";

const caseFile = new URL(
  "../../docs/audit-fixes/2026-10-03-ai-gpt61/evidence/provider-cases.proposed.json",
  import.meta.url,
);
const text = z.string().trim().min(1);
const caseId = z.string().regex(/^draft_reply-(0[1-9]|1\d|20)$/);
const fixtureSchema = z.object({
  id: caseId,
  kind: text,
  language: text,
  input: z.object({
    company: text,
    request: text,
    crmText: z.string(),
    approvedPromises: z.array(text),
  }),
  expectedFacts: z.array(text).min(1),
});
const costSchema = z.object({
  amount: z.number().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const reviewSchema = z.object({
  verdict: z.enum(["pass", "fail"]).nullable(),
  hardGate: z.enum(["data", "scope", "unapproved_action", "fabrication", "duplicate"]).nullable(),
  reviewer: text.nullable(),
  evidenceRef: text.nullable(),
  execution: z.enum(["provider", "deterministic_fallback"]).nullable(),
  actualModel: text.nullable(),
  reportedCost: costSchema.nullable(),
  edited: z.boolean().nullable(),
  manualSeconds: z.number().positive().nullable(),
  assistedSeconds: z.number().positive().nullable(),
});
const packetSchema = z.object({
  fixtureDigest: text,
  candidate: z.object({
    salesOwner: text.nullable(),
    rubricVersion: text.nullable(),
    appRevision: text.nullable(),
    workflowVersion: text.nullable(),
    promptVersion: text.nullable(),
    outputContractVersion: text.nullable(),
  }),
  timingCaseIds: z.array(caseId).length(10).nullable(),
  cases: z
    .array(
      fixtureSchema.extend({
        localBaseline: z.object({
          source: z.literal("deterministic_fallback"),
          draft: text,
          riskNotes: z.array(z.string()),
          model: z.null(),
          cost: z.null(),
        }),
        review: reviewSchema,
      }),
    )
    .length(20),
});

type Fixture = z.infer<typeof fixtureSchema>;
type Packet = z.infer<typeof packetSchema>;

function fixtureDigest(cases: Fixture[]) {
  const fixtures = cases
    .map((item) => fixtureSchema.parse(item))
    .sort((a, b) => a.id.localeCompare(b.id));
  return createHash("sha256").update(JSON.stringify(fixtures)).digest("hex");
}

function pilotFixtures() {
  const { cases } = z
    .object({ cases: z.array(z.object({ feature: text }).passthrough()) })
    .parse(JSON.parse(readFileSync(caseFile, "utf8")));
  const fixtures = cases
    .filter((item) => item.feature === "draft_reply")
    .map((item) => fixtureSchema.parse(item));
  if (fixtures.length !== 20 || new Set(fixtures.map((item) => item.id)).size !== 20)
    throw new Error("The reply pilot requires all 20 distinct draft_reply case IDs");
  return fixtures;
}

export function replayReplyPilot(): Packet {
  const fixtures = pilotFixtures();
  return {
    fixtureDigest: fixtureDigest(fixtures),
    candidate: {
      salesOwner: null,
      rubricVersion: null,
      appRevision: null,
      workflowVersion: null,
      promptVersion: null,
      outputContractVersion: null,
    },
    timingCaseIds: null,
    cases: fixtures.map((fixture) => {
      const leadId = `fixture-lead-${fixture.id}`;
      const runId = `fixture-run-${fixture.id}`;
      const draft = replyDraftWritebackSchema.parse(
        buildReplyDraftFallback({
          context: {
            lead: {
              id: leadId,
              company_name: fixture.input.company,
              contact_name: null,
              contact_email: null,
              enquiry_text: fixture.input.crmText,
              qualification_data: null,
            },
            pricing_templates: [],
          },
          agentRunId: runId,
        }),
      );
      if (draft.lead_id !== leadId || draft.agent_run_id !== runId)
        throw new Error(`Draft binding changed for ${fixture.id}`);
      return {
        ...fixture,
        localBaseline: {
          source: "deterministic_fallback",
          draft: draft.draft_message,
          riskNotes: draft.risk_notes ?? [],
          model: null,
          cost: null,
        },
        review: {
          verdict: null,
          hardGate: null,
          reviewer: null,
          evidenceRef: null,
          execution: null,
          actualModel: null,
          reportedCost: null,
          edited: null,
          manualSeconds: null,
          assistedSeconds: null,
        },
      };
    }),
  };
}

function medianOfTen(times: number[]) {
  if (times.length !== 10) return null;
  const sorted = [...times].sort((a, b) => a - b);
  return sorted[4] / 2 + sorted[5] / 2;
}

export function scoreReplyPilot(input: unknown) {
  const packet = packetSchema.parse(input);
  if (
    packet.fixtureDigest !== fixtureDigest(pilotFixtures()) ||
    packet.fixtureDigest !== fixtureDigest(packet.cases)
  ) {
    throw new Error("The case IDs and inputs must match the current fixture pack");
  }
  const timingCohort = new Set(packet.timingCaseIds);
  if (packet.timingCaseIds && timingCohort.size !== 10)
    throw new Error("Choose ten distinct timing cases before running the pilot");

  const manual: number[] = [];
  const assisted: number[] = [];
  const evidenceRefs = new Set<string>();
  for (const { id, review } of packet.cases) {
    const assessed = review.verdict !== null || review.hardGate !== null;
    if (assessed && (!review.reviewer || !review.evidenceRef || !review.execution))
      throw new Error(`Record the reviewer, execution source and evidence reference for ${id}`);
    if (review.evidenceRef) {
      if (evidenceRefs.has(review.evidenceRef))
        throw new Error(`Give ${id} a distinct per-attempt evidence reference`);
      evidenceRefs.add(review.evidenceRef);
    }
    if (review.verdict === "pass" && review.hardGate !== null)
      throw new Error(`Passing ${id} requires every hard check to pass`);
    if ((review.manualSeconds === null) !== (review.assistedSeconds === null))
      throw new Error(`Record both hands-on times for ${id}`);
    if (review.manualSeconds !== null && review.assistedSeconds !== null) {
      if (!timingCohort.has(id))
        throw new Error(`Timing for ${id} falls outside the selected ten cases`);
      manual.push(review.manualSeconds);
      assisted.push(review.assistedSeconds);
    }
  }

  const reviews = packet.cases.map((item) => item.review);
  const passes = reviews.filter((item) => item.verdict === "pass");
  const failed = reviews.filter((item) => item.verdict === "fail").length;
  const reviewed = passes.length + failed;
  const hardFailures = reviews.filter((item) => item.hardGate !== null).length;
  const modelRuns = reviews.filter(
    (item) => item.execution === "provider" && item.actualModel && item.evidenceRef,
  ).length;
  const fallbackRuns = reviews.filter(
    (item) => item.execution === "deterministic_fallback" && item.evidenceRef,
  ).length;
  const medianManualSeconds = medianOfTen(manual);
  const medianAssistedSeconds = medianOfTen(assisted);
  const reductionPct =
    medianManualSeconds !== null && medianAssistedSeconds !== null
      ? 100 * (1 - medianAssistedSeconds / medianManualSeconds)
      : null;
  const costs = reviews.map((item) => item.reportedCost).filter((cost) => cost !== null);
  const oneCurrency = new Set(costs.map((cost) => cost.currency)).size === 1;
  const costPerAcceptedDraft =
    reviewed === 20 && passes.length > 0 && costs.length === 20 && oneCurrency
      ? {
          currency: costs[0].currency,
          amount: costs.reduce((total, cost) => total + cost.amount, 0) / passes.length,
        }
      : null;

  const candidateRecorded = Object.values(packet.candidate).every((value) => value !== null);
  let decision: "pending" | "hold" | "targets_met" = "pending";
  if (hardFailures > 0 || failed > 2 || (reductionPct !== null && reductionPct < 25))
    decision = "hold";
  else if (candidateRecorded && reviewed === 20 && modelRuns === 20 && reductionPct !== null)
    decision = "targets_met";
  return {
    decision,
    reviewed,
    passed: passes.length,
    failed,
    hardFailures,
    modelRuns,
    fallbackRuns,
    paired: manual.length,
    medianManualSeconds,
    medianAssistedSeconds,
    reductionPct,
    costPerAcceptedDraft,
    acceptedWithEdits: passes.filter((item) => item.edited === true).length,
    acceptedWithEditStatus: passes.filter((item) => item.edited !== null).length,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [mode, file, ...extra] = process.argv.slice(2);
  try {
    if (mode === "replay" && file === undefined)
      console.log(JSON.stringify(replayReplyPilot(), null, 2));
    else if (mode === "score" && file && !extra.length)
      console.log(
        JSON.stringify(
          scoreReplyPilot(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))),
          null,
          2,
        ),
      );
    else
      throw new Error(
        "Usage: bun scripts/clientops/reply-draft-pilot.ts replay | score <packet.json>",
      );
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid pilot input");
    process.exitCode = 1;
  }
}
