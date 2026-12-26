import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Editing authorization code is exactly when a capability check goes missing, and a
 * missing check is invisible in review - the page simply works for someone it should
 * not. This counts the enforcement surface so a removal has to be deliberate.
 *
 * If a change legitimately adds or removes a check, update the number in the same commit
 * and say why in the message.
 *
 * 214 -> 223 on 2026-08-29, after nine PRs merged to main. Verified before changing:
 * every removal in the diff had a replacement, and no enforcement was dropped.
 *   +3  lead-import.ts  new file - leads.view on validate, leads.create on commit
 *   +2  approvals.ts    assignApprovalFn, gated approvals.decide
 *   +1  leads.ts        getLeadTimelineSummary, gated leads.view
 *   +3  quotes.ts       a widened import line and two comments, not new enforcement
 *
 * The six removals were all replacements: three are mocks in __tests__ (which this scan
 * does not read - it takes top-level files only), `requireCapabilityChecks(checks)` became
 * `requireCapability` plus `evaluateCapabilityChecks`, the import line widened rather than
 * shrank, and `requireCapability("quotes.view")` became `requireCapabilitySet(["quotes.view"],
 * ...)`, which still throws when that capability is absent.
 *
 * Note what this counts. The regex matches the bare string, so an import line naming two
 * helpers counts twice and a comment mentioning requireCapability counts once - three of
 * the nine above are not enforcement at all. That makes the guard noisy in one direction
 * only: it can go red for a documentary change, but it cannot go quiet when a real check
 * disappears. For this particular job, loud and sometimes wrong beats silent and sometimes
 * wrong.
 *
 * 223 -> 225 on 2026-08-29, for BD-3 slice 2 (the agent policy store). Established before
 * changing, not after: git diff main -- src/server-functions/ ':(exclude)*__tests__*'
 * filtered to requireCapability lines shows two + lines and no - lines at all, so nothing
 * that already enforced was moved, renamed or weakened.
 *   +2  agent-policy.ts  new file - the import line, and requireCapability("agents.configure")
 *                        in setAgentPolicyFn
 *
 * That single check is the entire write gate on the policy store. agents.configure is a new
 * capability held by super_admin and admin only; agents.run, which three roles hold, is
 * deliberately not sufficient, because pausing an agent stops it for every user.
 *
 * 225 -> 227 on 2026-08-29, for BD-3 slice 3 PR A (routes reading the effective catalogue
 * instead of the stale AGENT_DEFINITIONS value). Established before changing: git diff main
 * -- src/server-functions/ ':(exclude)*__tests__*' filtered to requireCapability lines shows
 * two + lines and no - lines at all, so nothing that already enforced was moved, renamed or
 * weakened.
 *   +2  agents-catalogue.ts  new file - the import line, and requireCapability("agents.view")
 *                            in getEffectiveAgentCatalogue
 *
 * Gated on agents.view rather than agents.configure: this is the read every page showing an
 * agent needs (agents, agents/$name, settings), and a paused agent is something anyone who
 * can see the agent should see - not just whoever can pause it.
 *
 * 227 -> 228 on 2026-09-03, for the agent run input redaction. Established before changing:
 * the count over src/server-functions/*.ts is 228, and the only source change is one added
 * import name — nothing that already enforced was removed or weakened.
 *   +1  agent-runs.ts  requireCapabilitySet added to the existing authorization.server import
 *    0  agent-runs.ts  getAgentHistoryPage's requireCapability("agents.view") became
 *                      requireCapabilitySet(["agents.view"], { optional: ... }) — count
 *                      neutral, because this regex matches the substring
 *
 * agents.view is still required and still throws on denial. The optional capabilities are not
 * a second gate: they are read as booleans so the history page can redact each run's content
 * against its own subject, rather than shipping every run's input and summary to anyone who
 * can see the agent.
 *
 * Note for whoever edits that handler's comment next: it deliberately avoids writing the
 * tracked identifier in prose. An earlier draft said "exactly as `requireCapability` did",
 * which this counter matched as a 229th occurrence — a documentary false positive. Keep
 * prose in that directory clear of the literal string, or this number drifts for a reason
 * that has nothing to do with enforcement.
 *
 * 228 -> 226 on 2026-09-03, for the directory and ai-review reads' redaction — the second and
 * third of the three reads this branch redacts, the history page above being the first.
 * Established before changing: git diff origin/main -- src/server-functions/
 * ':(exclude)*__tests__*' shows only agent-runs.ts changed, and every requireCapability line in
 * it is either an import name or a one-for-one call substitution — no bare check dropped
 * without a requireCapabilitySet replacement that still throws on denial for that capability.
 *   -1  agent-runs.ts  getAgentDirectoryRead's redaction. Already on this branch (commit
 *                      b01ad41) before this count was re-derived, and the reason the test went
 *                      red: requireCapability dropped from the import once both
 *                      getAgentHistoryPage and getAgentDirectoryRead called
 *                      requireCapabilitySet instead of requireCapability — the import shrank
 *                      from three names to two. getAgentDirectoryRead's own
 *                      requireCapability("agents.view") became requireCapabilitySet(
 *                      ["agents.view"], { optional: AGENT_SUBJECT_VIEW_CAPABILITIES }) — one
 *                      call for one call, count neutral on its own.
 *   -1  agent-runs.ts  getAiReviewRead's redaction (this change). requireCapabilityChecks
 *                      dropped from the import: it had no remaining caller once
 *                      getAiReviewRead's requireCapabilityChecks([{ capability:
 *                      "approvals.view" }, { capability: "agents.view" }]) became
 *                      requireCapabilitySet(["approvals.view", "agents.view"], { optional:
 *                      AGENT_SUBJECT_VIEW_CAPABILITIES }) — again one call for one call, count
 *                      neutral on its own. The now-dead import is the only reason the total
 *                      moved.
 *
 * approvals.view and agents.view are both still required on the ai-review read and both still
 * throw on denial, exactly as the two-check pair they replaced; agents.view is likewise still
 * required on the directory read, exactly as the single check it replaced. Nothing that
 * previously enforced was removed or weakened. The optional capabilities are not a second gate
 * on either read: they are read as booleans so loadAgentDirectoryRead and loadAiReviewRead can
 * redact each run's content against its own subject, the same as the history page already does
 * — not shipping every run's summary and subject to anyone who can see agents (and, on
 * ai-review, approvals).
 *
 * 226, pattern widened, on 2026-09-04, for row-level agent redaction (BD-3 slice 3 PR C). The
 * count itself did not move: it fell from 226 to 222 on this branch, and the four that
 * disappeared were not four checks that stopped enforcing. They were three call sites in
 * agent-runs.ts (getAgentDirectoryRead, getAgentHistoryPage, getAiReviewRead) that swapped
 * requireCapabilitySet(...) for requirePageAuthorization(...), plus that name's own import
 * line — requirePageAuthorization does not contain the substring "requireCapability", so the
 * old regex went blind to all four the moment the swap landed.
 *
 * requirePageAuthorization is an enforcement call, not a different kind of thing: it takes the
 * same required-capabilities list requireCapabilitySet did and throws on a denied required
 * capability exactly as requireCapabilitySet and requireCapability do. What it adds is the row
 * authorizer (RowAuthorizer) that the read model uses afterward to redact per record — that is
 * additional behavior layered on top of the same required-capability enforcement, not a
 * replacement for it. So the scan below now matches both identifiers, the constant stays at
 * 226 to reflect that the surface itself is unchanged, and a future handler that calls
 * requirePageAuthorization instead of requireCapability/requireCapabilitySet will still be
 * counted rather than silently falling outside the guard's view.
 *
 * Verified before changing: grep -c for requirePageAuthorization across src/server-functions/
 * agent-runs.ts (the only top-level file using it) finds 4 occurrences — the import line plus
 * the three call sites named above — and 222 + 4 = 226, the same total this file already
 * expected before the swap.
 *
 * 226 -> 227 on 2026-09-04, for the tasks list gaining row-level redaction. getTasks swapped
 * its single-capability check for the page authorizer, so tasks.ts now imports both helpers
 * where it previously imported one. Established by measurement: the count over
 * src/server-functions/ reads 227.
 *   +1  tasks.ts  the page-authorizer name added to the existing import
 *    0  tasks.ts  getTasks' call site swapped one counted identifier for the other
 *
 * tasks.view is still required and still throws on denial; createTask and updateTask are
 * untouched. What the swap adds is the row authorizer, so a deny override scoped to one task
 * now redacts that row — the list previously ignored what updateTask already enforced.
 *
 * A caution for whoever edits that handler next, because this has now cost four separate
 * people time: the scan matches these identifiers as bare substrings, so naming them in a
 * COMMENT inflates the count. The first draft of getTasks' docblock mentioned them three
 * times and pushed this to 230, which reads as four new enforcement sites that do not exist.
 * That comment now names behaviour rather than functions, and says why.
 */
/*
 * 227 -> 225 on 2026-09-05, for the quotes list gaining row-level redaction — and this one
 * goes DOWN, which needs explaining, because a falling count normally means enforcement was
 * removed. It was not.
 *
 * getQuotesPage swapped its capability-set call for the page authorizer. That swap is
 * count-neutral: both names are matched, and both appear once in the import and once at the
 * call site. The drop of 2 comes from deleting a two-line COMMENT in that handler which named
 * both helpers in prose. Its replacement follows the convention tasks.ts established and names
 * behaviour instead.
 *
 * Which means this constant has been 2 too high since that comment was written. The guard has
 * been counting two phantom enforcement sites, and only removing the prose revealed it. 225 is
 * the number of real calls and imports, verified by measurement over src/server-functions/.
 *
 * Every quotes.view gate that existed still exists — getQuotesPage still requires it and still
 * throws on denial. What the swap adds is the row authorizer, so a deny override scoped to one
 * lead or client now redacts that quote's company name.
 *
 * Sixth time prose has moved this number on this project, and the first where it had been wrong
 * for weeks rather than minutes. If you are about to write either identifier in a comment under
 * src/server-functions/: don't.
 */
/*
 * 225 -> 222 in T02/T03: the Admin navigation loop's per-item gate moved into the
 * request-context policy evaluator (-1). The dashboard's imported/called single-domain
 * gate became a multi-domain gate so accounting can enter through job sheets (-2).
 * The same authorization is still checked before querying, with row scopes in SQL.
 * Measured each top-level server-function file against audited origin/main before updating.
 */
/*
 * 222 -> 218 in T04, measured per top-level server-function file against the
 * previous commit: lead-import -1 and client-import -1 because their broad
 * create-only commit gates became a create-or-update admission check followed
 * by mandatory transaction-local authorization of every row effect. Event
 * import -2 because global account/contact create gates were removed; the
 * campaign gates remain and each actual account/contact create is now checked
 * against its current target before any row write. The new row authorizer is
 * under src/server/imports and is covered by real PostgreSQL denial/rollback
 * tests, so this textual entrypoint counter intentionally does not count it.
 */
/*
 * 218 -> 220 in T06: createQuoteRevision adds two explicit server-function
 * gates (quotes.create and quotes.view). The existing updateQuote gate remains;
 * both endpoints also recheck current actor/row scope inside the transaction.
 * Measured across top-level server-function files after this change.
 */
/*
 * 220 -> 222 in T07: the retained combined quote endpoint now checks
 * quotes.issue and approvals.decide in addition to quotes.approve before the
 * transaction command. The separate approve, issue and accept gates remain;
 * each command rechecks current actor and locked quote scope in PostgreSQL.
 * Measured across top-level server-function files after the change.
 */
/*
 * 222 -> 224 in T08: one former Xero write gate was replaced by three
 * separate note, manual confirmation and correction gates (+2). Each scopes
 * to the portion, then the command rechecks current actor and row permission
 * after locking the portion in PostgreSQL.
 */
/*
 * 224 -> 225 in T11: getMessageHandoffFn adds one approvals.view check for the
 * selected approved draft. Claim, recovery and manual-send mutations perform
 * their scoped checks inside the locked PostgreSQL command; a targetless precheck
 * would deny a legitimate resource-scoped allow and cannot replace those checks.
 */
/*
 * 225 -> 231 in T12. The paged Tasks read adds one tasks.view gate.
 * Approvals replaces the old unbounded read's one gate with three scoped
 * page/detail/last-reviewed gates (+2). The new purpose-scoped people search
 * file contributes an import and two gates for assignment and other purposes
 * (+3). No existing mutation gate was removed.
 */
// T15: net +3 lexical matches after retiring direct import writes and adding
// the new kind-specific preview gates. Commit/resume recheck per row in the
// import service; the contract test accounts for those delegated handlers.
// T16: +3 counted calls. The explicit Job Sheet header mutation has its own
// resource-scoped write gate. The detail read adds optional update/accept controls
// and a linked-account visibility check for the company label; required gates remain.
// R05: +3 lexical matches. agent-policy adds the required read gate and its import
// (+2 requirePageAuthorization), plus agents.configure on rollback (+1).
// The original configure write gate remains and physical denied-write tests cover both.
// R06: auxiliary-agent-runs adds one agents.view gate and its import (+2).
// R07: the new bounded queue BFF adds one required page authorization gate.
/*
 * 243 -> 241 in the 2026-11-09 review fixes, re-derived by measuring the final tree over
 * src/server-functions/*.ts. The count falls because the two remaining legacy composite
 * endpoints were deleted (getAccountWorkspace in accounts.ts and getQuoteVersions in
 * quotes.ts, one lexical match each), company-workspace's rewrite dropped one comment match
 * while replacing the broad gate with scoped per-section gates (count-neutral for the call
 * sites), and the reactivate handler gained one explicit capability decision (+1).
 * Net -2. Nothing that previously enforced a capability for a reachable endpoint was
 * weakened: the deleted endpoints were superseded by the scoped company-workspace and
 * quote-document reads, and every new gate is stricter than the one it replaced.
 */
// Run-detail read: +1 required agents.view gate; the read model then checks the subject's
// row-level visibility (or actor ownership for Note Tidy) before loading trace metadata.
// Quote template settings add two gates and their import. Invitation recovery adds one scope check.
// Lead writes: +1 for the assignee check in leads.ts authorizeLeadLinks (assigned_to must be a
// profile the caller may target); linked parents reuse authorizeDomainLinks.
// Draft review evidence adds an approvals.view guard for reads outside the authorized claim path.
// Campaign Planner adds seven webinar guards and five outreach guards, plus one
// import in each module. Resource-specific authorization still runs in the services.
// Guided sales adds seven guarded handlers plus the capability helper import.
// Native AI Ops adds five guarded endpoints and one capability helper import.
// Native campaign and handoff previews share one agents.run entry gate. Record grants are checked again per subject.
// The daily briefing entry checks agents.run before reading the actor snapshot.
// Client 360 uses the same agents.run gate before checking individual records.
// The callback preview requires agents.run before validating the current campaign and member.
// The native Sales action centre adds one agents.run entry gate.
// Owner-confirmed call preparation and the direct browser command each add one agents.run gate.
// Dated campaign handoff adds a campaigns.manage check alongside tasks.create.
// Sales projects add four server functions: three explicit two-capability gates and the
// quotation manager queue, which verifies its dedicated manager identity inside the command.
// The shared helper import accounts for the remaining lexical match.
const EXPECTED_REQUIRE_CAPABILITY_CALLS = 291;

describe("authorization surface", () => {
  it("still enforces the same number of capability checks", () => {
    const dir = resolve(process.cwd(), "src/server-functions");
    let count = 0;

    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
      const source = readFileSync(resolve(dir, entry.name), "utf8");
      // requirePageAuthorization is counted alongside requireCapability: it is the same kind
      // of call (required capabilities, throws on denial) under a different name, introduced
      // when a call site adds row-level redaction on top of the same enforcement. Without this,
      // the guard would be blind to any handler that uses requirePageAuthorization instead of
      // requireCapability/requireCapabilitySet.
      count += source.match(/requireCapability|requirePageAuthorization/g)?.length ?? 0;
    }

    expect(count).toBe(EXPECTED_REQUIRE_CAPABILITY_CALLS);
  });
});
