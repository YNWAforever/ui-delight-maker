import { createHash } from "node:crypto";
import { OperationError } from "@/lib/operations/errors";
import type { JobSheetMutationInput } from "@/lib/operations/input-schemas";
import type { JobSheet } from "@/lib/types";
import {
  loadProfileAuthorizations,
  requireResolvedCapability,
} from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import {
  acceptJobSheet,
  listJobSheetPortions,
  replaceJobSheetPortions,
  updateJobSheetHeader,
  type UpdateJobSheetHeaderInput,
} from "@/server/repositories/job-sheets";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";

type VersionedSheet = Pick<JobSheetMutationInput, "id" | "expectedVersion">;
type SheetReceipt = { sheetId: string; version: number; receipt: string };

function changeSheet<Result>(
  actorId: string,
  scope: "job_sheet.header" | "job_sheet.portions" | "job_sheet.accept",
  input: VersionedSheet,
  write: (db: Queryable) => Promise<unknown>,
  read: (db: Queryable, sheet: JobSheet) => Promise<Result>,
) {
  return transaction(async (db) => {
    const sheet = await queryOne<JobSheet>(
      "select * from job_sheets where id=$1 for update",
      [input.id],
      db,
    );
    if (!sheet) throw new OperationError("NOT_FOUND", "Job sheet is unavailable");
    const actor = await queryOne(
      "select id from profiles where id=$1 and status='active' for share",
      [actorId],
      db,
    );
    const context = actor && (await loadProfileAuthorizations(db, [actorId])).get(actorId);
    if (!context) throw new OperationError("FORBIDDEN", "Job sheet change is not authorized");
    const ownerProfileId = sheet.sales_owner ?? sheet.accounting_owner ?? undefined;
    requireResolvedCapability(
      context,
      scope === "job_sheet.accept" ? "job_sheets.accept" : "job_sheets.update_billing",
      { resourceType: "job_sheet", resourceId: input.id, ownerProfileId },
    );
    const claim = await claimCommandReceipt<SheetReceipt>(db, {
      actorId,
      scope,
      idempotencyKey: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
      payload: input,
    });
    if (claim.kind === "replay") {
      if (claim.result.sheetId !== sheet.id || claim.result.version !== sheet.row_version)
        throw new OperationError("CONFLICT", "The job sheet changed after this action. Reload it.");
      return { receipt: claim.result.receipt, result: await read(db, sheet) };
    }
    if (sheet.row_version !== input.expectedVersion)
      throw new OperationError("CONFLICT", "The job sheet changed. Reload and review it again.");
    await write(db);
    const current = await queryOne<JobSheet>(
      "select * from job_sheets where id=$1",
      [sheet.id],
      db,
    );
    if (!current) throw new OperationError("NOT_FOUND", "Job sheet is unavailable");
    await completeCommandReceipt(db, claim.id, {
      sheetId: sheet.id,
      version: current.row_version,
      receipt: claim.id,
    } satisfies SheetReceipt);
    return { receipt: claim.id, result: await read(db, current) };
  });
}

export function saveJobSheetHeader(
  actorId: string,
  input: UpdateJobSheetHeaderInput & VersionedSheet,
) {
  return changeSheet(
    actorId,
    "job_sheet.header",
    input,
    (db) => updateJobSheetHeader(input.id, input, actorId, db),
    async (_db, sheet) => sheet,
  );
}

export function saveJobSheetPortions(actorId: string, input: JobSheetMutationInput) {
  return changeSheet(
    actorId,
    "job_sheet.portions",
    input,
    (db) => replaceJobSheetPortions(input.id, input.portions, db, input.expectedVersion),
    (db) => listJobSheetPortions(input.id, db),
  );
}

export function signOffJobSheet(actorId: string, input: VersionedSheet) {
  return changeSheet(
    actorId,
    "job_sheet.accept",
    input,
    (db) => acceptJobSheet(input.id, { accepted_by: actorId }, db),
    async (_db, sheet) => sheet,
  );
}
