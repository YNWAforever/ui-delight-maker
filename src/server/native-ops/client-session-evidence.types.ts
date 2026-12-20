import type {
  ClientSessionResult,
  ClientSessionStep,
  ClientSessionWork,
} from "@/lib/client-sessions";
import type { ClientSessionLocator } from "./client-session-directory.server";

export type ClientSessionEvidence = {
  work: ClientSessionWork;
  locator: ClientSessionLocator;
  parentReference: string | null;
  actionReferences: readonly string[];
  // A ranked project can display a child's action. Never infer its target
  // from the current winner after confirmation.
  originReference?: string;
  currentQuotation?: string;
  optionSetId?: string;
  revisionSourceId?: string;
  issuedVersionId?: string;
  step: ClientSessionStep | null;
};

export type ClientSessionExpectation = { review_id?: string; version?: number };

export type ClientSessionCheck = {
  outcome: "verified" | "unverified" | "unavailable";
  evidence?: NonNullable<ClientSessionResult["evidence"]>;
  savedReference?: string;
  verifiedOptionSetId?: string;
  notice?: string;
};
