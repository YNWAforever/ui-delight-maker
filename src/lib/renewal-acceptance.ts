import { z } from "zod";

export const renewalEvidenceKind = z.enum(["signed_document", "client_email", "purchase_order"]);
export type RenewalEvidenceKind = z.infer<typeof renewalEvidenceKind>;

export const renewalEvidenceReference = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[^\r\n]+$/);

export const renewalEvidenceInput = z.strictObject({
  kind: renewalEvidenceKind,
  reference: renewalEvidenceReference,
});
export type RenewalEvidenceInput = z.infer<typeof renewalEvidenceInput>;
