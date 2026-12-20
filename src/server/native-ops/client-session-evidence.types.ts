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
  step: ClientSessionStep | null;
};

export type ClientSessionExpectation = { review_id?: string; version?: number };

export type ClientSessionCheck = {
  outcome: "verified" | "unverified" | "unavailable";
  evidence?: NonNullable<ClientSessionResult["evidence"]>;
  notice?: string;
};
