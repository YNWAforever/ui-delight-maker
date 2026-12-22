import { expect, it, vi } from "vitest";
import { outcomePage } from "../callback-outcome-page.server";
import { callbackPage } from "../callback-page.server";
import { campaignBriefPage } from "../campaign-brief-page.server";
import { messagePage } from "../campaign-message-page.server";
import { operationsPage } from "../campaign-operations-page.server";
import { conversionPage } from "../consultation-conversion-page.server";
import { consultationQuotePage } from "../consultation-quote-page.server";
import { consultationScopePage } from "../consultation-scope-page.server";
import { guidedOutcomePage, guidedSendPage } from "../guided-quotation-followthrough-page.server";
import { guidedIssuePage, guidedIssuedDownload } from "../guided-quotation-issue-page.server";
import { guidedConversionPage, guidedQuotationDownload } from "../guided-quotation-pdf-page.server";
import { guidedRevisionPage } from "../guided-quotation-revision-page.server";
import { guidedQuoteApprovalPage } from "../guided-quote-approval-page.server";
import { guidedQuotePage } from "../guided-quote-page.server";
import { leadPage } from "../lead-draft-page.server";
import {
  proposalOptionPromotionPage,
  proposalOptionsPage,
} from "../proposal-alternatives-page.server";
import { acceptancePage } from "../quotation-acceptance-page.server";
import {
  conversionPage as quotationConversionPage,
  quotationDownload,
} from "../quotation-conversion-page.server";
import { managerPage, quotationPage } from "../quotation-page.server";
import { renewalAcceptancePage } from "../renewal-acceptance-page.server";
import { renewalDraftPage } from "../renewal-draft-page.server";

vi.mock("@/lib/auth/neon-auth.server", async (original) => ({
  ...(await original<typeof import("@/lib/auth/neon-auth.server")>()),
  getNeonAuthSession: async () => null,
  getNeonAuthIdentity: async () => null,
}));

// A link opened in a signed-out browser must never be a dead end.
it.each([
  ["callback", callbackPage],
  ["callback outcome", outcomePage],
  ["campaign brief", campaignBriefPage],
  ["campaign messages", messagePage],
  ["campaign report", operationsPage],
  ["consultation conversion", conversionPage],
  ["consultation quote", consultationQuotePage],
  ["consultation scope", consultationScopePage],
  ["guided approval request", guidedQuoteApprovalPage],
  ["guided manager decision", guidedQuotePage],
  ["guided PDF", guidedConversionPage],
  ["guided PDF download", guidedQuotationDownload],
  ["guided issuance", guidedIssuePage],
  ["issued PDF download", guidedIssuedDownload],
  ["guided send record", guidedSendPage],
  ["guided client outcome", guidedOutcomePage],
  ["guided revision", guidedRevisionPage],
  ["lead draft", leadPage],
  ["proposal options", proposalOptionsPage],
  ["proposal promotion", proposalOptionPromotionPage],
  ["quotation", quotationPage],
  ["quotation manager", managerPage],
  ["quotation conversion", quotationConversionPage],
  ["quotation PDF download", quotationDownload],
  ["quotation acceptance", acceptancePage],
  ["renewal draft", renewalDraftPage],
  ["renewal acceptance", renewalAcceptancePage],
])("offers a way to sign in on a closed %s link", async (_name, page) => {
  const response = await page(
    new Request("https://clientops-uat-20260930.vercel.app/api/review?id=closed"),
  );
  const html = await response.text();
  expect(response.status).toBe(403);
  expect(html).toContain(
    '<a href="/login" target="_blank" rel="noreferrer">Sign in to ClientOps UAT</a>',
  );
  expect(html.match(/href=["']\/login/g)).toHaveLength(1);
  expect(html).not.toContain("<form");
  expect(html).not.toContain("UAT · UAT");
});
