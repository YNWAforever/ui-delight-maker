import { createHash } from "node:crypto";
import { OperationError } from "@/lib/operations/errors";
import type { NewJobSheetPortion } from "@/lib/quote-to-cash";
import type { JobSheet, Profile } from "@/lib/types";
import {
  loadAuthorizationForProfile,
  requireResolvedCapability,
} from "@/server/auth/authorization.server";
import { queryOne, transaction } from "@/server/db/neon.server";
import {
  acceptJobSheet,
  listJobSheetPortions,
  replaceJobSheetPortions,
  updateJobSheetHeader,
  type UpdateJobSheetHeaderInput,
} from "@/server/repositories/job-sheets";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";

type SheetCommand = { id: string; expectedVersion: number } & (
  | { kind: "accept" }
  | ({ kind: "header" } & UpdateJobSheetHeaderInput)
  | { kind: "portions"; portions: NewJobSheetPortion[] }
);

type SheetReceipt = { jobSheetId: string; rowVersion: number; receiptId: string };

export function runJobSheetCommand(actorId: string, input: SheetCommand) {
  return transaction(async (db) => {
    const sheet = await queryOne<JobSheet>(
      "select * from job_sheets where id=$1 for update",
      [input.id],
      db,
    );
    if (!sheet) throw new OperationError("NOT_FOUND", "Job sheet is unavailable");
    const actor = await queryOne<Profile>(
      "select * from profiles where id=$1 and status='active' for share",
      [actorId],
      db,
    );
    if (!actor) throw new OperationError("FORBIDDEN", "An active profile is required");
    const auth = await loadAuthorizationForProfile(actor, db);
    const ownerProfileId = sheet.sales_owner ?? sheet.accounting_owner ?? undefined;
    const capability = input.kind === "accept" ? "job_sheets.accept" : "job_sheets.update_billing";
    requireResolvedCapability(auth, capability, {
      resourceType: "job_sheet",
      resourceId: input.id,
      ownerProfileId,
    });
    if (input.kind === "portions") {
      const existing = await listJobSheetPortions(input.id, db);
      for (const portion of existing) {
        requireResolvedCapability(auth, capability, {
          resourceType: "job_sheet_portion",
          resourceId: portion.id,
          ownerProfileId,
        });
      }
    }
    const claim = await claimCommandReceipt<SheetReceipt>(db, {
      actorId,
      scope: `job_sheet.${input.kind}`,
      idempotencyKey: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
      payload: input,
    });
    if (claim.kind === "replay") {
      if (input.kind === "portions" && sheet.row_version !== claim.result.rowVersion) {
        throw new OperationError(
          "CONFLICT",
          "Billing plan changed after the save. Reload the job sheet.",
        );
      }
      return {
        ...claim.result,
        portions: input.kind === "portions" ? await listJobSheetPortions(input.id, db) : [],
      };
    }
    if (sheet.row_version !== input.expectedVersion) {
      throw new OperationError(
        "CONFLICT",
        "Job sheet changed since it was opened. Reload before confirming.",
      );
    }
    if (input.kind === "accept") {
      await acceptJobSheet(input.id, { accepted_by: actorId }, db);
    } else if (input.kind === "header") {
      await updateJobSheetHeader(input.id, input, actorId, db);
    } else {
      await replaceJobSheetPortions(input.id, input.portions, db, input.expectedVersion);
    }
    const current = await queryOne<{ row_version: number }>(
      "select row_version from job_sheets where id=$1",
      [input.id],
      db,
    );
    if (!current) throw new OperationError("CONFLICT", "Job sheet is unavailable");
    const result: SheetReceipt = {
      jobSheetId: input.id,
      rowVersion: current.row_version,
      receiptId: claim.id,
    };
    await completeCommandReceipt(db, claim.id, result);
    return {
      ...result,
      portions: input.kind === "portions" ? await listJobSheetPortions(input.id, db) : [],
    };
  });
}
