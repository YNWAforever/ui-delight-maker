import { z } from "zod";
import { AdminError } from "@/lib/admin/errors";
import { evaluateAuthorization } from "@/lib/admin/policy";
import type { SalesProjectEvent, SalesProjectView } from "@/lib/sales-project";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import {
  readOfficialConversion,
  type OfficialConversionRead,
} from "@/server/commands/official-quotation.server";
import {
  acceptancePath,
  acceptedSheet,
  handoffEnabled,
  issuedRecord,
} from "@/server/commands/quotation-handoff.server";
import { query, type Queryable } from "@/server/db/neon.server";
import { handoffPlan, passedHandoffCheck } from "./handoff.server";

type CommercialProjection = Pick<
  SalesProjectView,
  | "stage"
  | "stage_label"
  | "next_owner"
  | "next_step"
  | "waiting"
  | "attention"
  | "amount"
  | "primary_action"
  | "official_quote"
  | "job_sheet"
> & { events: SalesProjectEvent[] };

function reconciliation(): CommercialProjection {
  return {
    stage: "reconciliation_required",
    stage_label: "Quotation evidence needs review",
    next_owner: "You",
    next_step:
      "Check the quotation evidence and current access before taking another commercial action.",
    waiting: false,
    attention: true,
    amount: null,
    primary_action: null,
    events: [],
  };
}

type CommercialEvidence = Pick<CommercialProjection, "amount" | "official_quote" | "events">;
const acceptedTimestamp = z.iso.datetime({ offset: true });

function expired(evidence: CommercialEvidence): CommercialProjection {
  return {
    ...reconciliation(),
    ...evidence,
    stage: "quotation_expired",
    stage_label: "Quotation expired",
    next_step: "Check the expired quotation before arranging a fresh review.",
  };
}

async function issuanceReceipt(db: Queryable, version: string) {
  const receipts = await query<{ id: string }>(
    `select c.id from quote_versions v join command_receipts c
     on c.scope='quote.issue' and c.actor_id=v.created_by and c.created_at=v.created_at
     and c.result#>>'{quote,id}'=v.quote_id::text and c.result#>>'{version,id}'=v.id::text
     where v.id=$1 and v.reason='issued' limit 2`,
    [version],
    db,
  );
  return receipts.length === 1 ? receipts[0].id : null;
}

async function readIssuedProject(
  db: Queryable,
  auth: RequestAuthorization,
  converted: Extract<OfficialConversionRead, { state: "converted" }>,
  evidence: CommercialEvidence,
  origin: string,
): Promise<CommercialProjection> {
  if (converted.status === "expired") return expired(evidence);
  const blocked = { ...reconciliation(), ...evidence };
  if (!["sent", "viewed", "accepted"].includes(converted.status)) return blocked;

  try {
    const issued = await issuedRecord(db, converted.id);
    if (!issued?.matches) return blocked;
    const plan = await handoffPlan(auth, converted.id, db);
    if (plan.quoteStatus !== converted.status || !passedHandoffCheck(plan, "issued"))
      return blocked;
    const issuedEvidence: CommercialEvidence = {
      ...evidence,
      official_quote: { number: converted.number, issued_version: issued.version_number },
      events: [
        ...evidence.events,
        {
          id: issued.id,
          kind: "quotation_issued",
          label: "Quotation issued",
          at: new Date(issued.issued_at).toISOString(),
          receipt: await issuanceReceipt(db, issued.id),
        },
      ],
    };

    if (converted.status !== "accepted") {
      if (!issued.valid) return expired(issuedEvidence);
      const handoff = handoffEnabled();
      return {
        ...issuedEvidence,
        stage: "acceptance_required",
        stage_label: "Issued · Accounting verification pending",
        next_owner: "Accounting",
        next_step: handoff
          ? "Accounting must verify client acceptance against the current issued version."
          : "Accounting verification is not available from this project.",
        waiting: true,
        attention: !handoff,
        primary_action: handoff
          ? {
              kind: "navigate",
              label: "Accounting review",
              url: origin + acceptancePath(converted.id, issued.id),
              audience: "accounting",
            }
          : null,
      };
    }

    const sheet = await acceptedSheet(db, converted.id, issued.id);
    if (
      !sheet ||
      !passedHandoffCheck(plan, "acceptance") ||
      plan.sheet !== sheet.number ||
      plan.sheetStatus !== sheet.status ||
      plan.href !== "/job-sheets/" + sheet.id
    )
      return { ...blocked, ...issuedEvidence };

    const acceptedAt = acceptedTimestamp.safeParse(sheet.accepted_snapshot_at);
    if (!acceptedAt.success) return { ...blocked, ...issuedEvidence };

    const locked =
      sheet.status === "accepted" &&
      !!sheet.locked_at &&
      !!sheet.sheet_accepted_at &&
      plan.accountingStage === "accounting_accepted";
    const inReview =
      sheet.status === "accounting_review" &&
      !sheet.locked_at &&
      (plan.accountingStage === "accounting_review" ||
        plan.accountingStage === "ready_for_accounting");
    if (!locked && !inReview) return { ...blocked, ...issuedEvidence };

    const ready = inReview && plan.accountingStage === "ready_for_accounting";
    const events: SalesProjectEvent[] = [
      ...issuedEvidence.events,
      {
        id: sheet.receipt,
        kind: "client_acceptance_verified",
        label: "Client acceptance verified",
        at: new Date(acceptedAt.data).toISOString(),
        receipt: sheet.receipt,
      },
    ];
    if (locked && sheet.sheet_accepted_at)
      events.push({
        id: "job-sheet-locked:" + sheet.id,
        kind: "job_sheet_locked",
        label: "Accounting accepted and locked the job sheet",
        at: new Date(sheet.sheet_accepted_at).toISOString(),
        receipt: null,
      });
    return {
      ...issuedEvidence,
      events,
      stage: locked ? "accounting_accepted" : ready ? "ready_for_accounting" : "accounting_review",
      stage_label: locked
        ? "Accounting accepted"
        : ready
          ? "Ready for Accounting review"
          : "Accounting review in progress",
      next_owner: "Accounting",
      next_step: locked
        ? "The job sheet is locked. Refer any changes to Accounting."
        : "Accounting reviews the job sheet and confirms sign-off separately.",
      waiting: !locked,
      attention: false,
      job_sheet: { number: sheet.number, status: sheet.status },
      primary_action: {
        kind: "navigate",
        label: "Open job sheet",
        url: plan.href,
        audience: "you",
      },
    };
  } catch (error) {
    if (error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code))
      return blocked;
    throw error;
  }
}

export async function readProjectCommercial(
  db: Queryable,
  auth: RequestAuthorization,
  source: { draftId: string; origin: string },
): Promise<CommercialProjection> {
  const converted = await readOfficialConversion(db, auth.actor.profileId, source.draftId);
  if (converted.state === "unavailable") return reconciliation();
  if (converted.state === "ready")
    return {
      stage: "conversion_required",
      stage_label: "Approved by manager",
      next_owner: "You",
      next_step: "Review the approved terms before creating the official quotation and PDF.",
      waiting: false,
      attention: false,
      amount: null,
      primary_action: {
        kind: "navigate",
        label: "Review official quotation",
        url: source.origin + "/api/quotation-conversion?id=" + source.draftId,
        audience: "you",
      },
      events: [],
    };

  const evidence: CommercialEvidence = {
    amount: { currency: converted.currency, value: converted.total },
    official_quote: { number: converted.number, issued_version: null },
    events: [
      {
        id: converted.conversionReceipt,
        kind: "official_converted",
        label: "Official quotation and PDF created",
        at: converted.convertedAt,
        receipt: converted.conversionReceipt,
      },
    ],
  };
  if (converted.status !== "approved")
    return readIssuedProject(db, auth, converted, evidence, source.origin);

  const canIssue = evaluateAuthorization({
    ...auth,
    capability: "quotes.issue",
    target: {
      resourceType: "quote",
      resourceId: converted.id,
      ownerProfileId: auth.actor.profileId,
    },
  }).allowed;
  return {
    ...evidence,
    stage: "issuance_required",
    stage_label: "Official quotation ready for issuance",
    next_owner: canIssue ? "You" : "Authorized issuer",
    next_step: canIssue
      ? "Open the quotation and review the current approved terms before issuing."
      : "An authorized issuer must issue this quotation before Accounting can verify acceptance.",
    waiting: !canIssue,
    attention: false,
    primary_action: canIssue
      ? {
          kind: "navigate",
          label: "Open quotation",
          url: "/quotes/" + converted.id,
          audience: "you",
        }
      : null,
  };
}
