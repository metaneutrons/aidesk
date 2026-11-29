# Enterprise code and UX audit

**Decision.** Fix the project deletion gate, outbound mail after archive, and the audience of restored drafts before broadening deployment. Each can turn an ordinary operator action into an irreversible outcome. Schedule the inbox query and API contract work next. Splitting the largest files first would leave the underlying behavior intact.

**Baseline.** 29 November 2026, checkout `test/mailjet-connection-form`, commit `5ca942d47a914eeab2ce56739abee2f1a9b4bbe2`. Its Git tree matches the locally recorded `origin/main` at `4efcf10`. Line numbers below refer to that tree. The review followed representative paths from UI, REST and MCP through domain rules, persistence and background jobs. Severity reflects the consequence of a plausible failure. The findings describe reachable behavior and do not establish that an incident occurred in production.

## What to keep

The route registry already drives OpenAPI and most MCP tools. Versioned configuration changes have a shared transactional entry point. Archive policy, calendar calculations, permission checks and upload limits have named domain or server modules. These are useful boundaries to extend. The review found most drift where a second caller reconstructs part of a rule, or where a UI saves less information than the server needs to interpret an action. See `src/server/api/openapi.ts`, [`src/server/changes.ts:47`](../src/server/changes.ts#L47), [`src/server/archive.ts:21`](../src/server/archive.ts#L21) and [`src/domain/limits.ts:60`](../src/domain/limits.ts#L60).

## Release priorities

### 1. High · An incomplete export can authorize permanent deletion

An export catches **every** object-read error, records the object as missing and publishes the ZIP. A temporary storage failure can therefore produce a valid export record without an attachment that still exists. Deletion checks the age and presence of the ZIP, then deletes the project and its original objects. The UI drops the missing-object count from its export model and enables deletion based on the typed name and date. The export test explicitly permits a partial ZIP. An audit fixture added a missing object reference to an archived project, verified a positive missing-object count and observed successful deletion.

There is a second timing gap. Export reads can begin on an active project and finish after it is archived. The recorded completion time can then qualify a pre-archive snapshot. Deletion also checks export age before locking the project and only checks that it is currently archived under the lock.

**Refactoring.** Keep partial exports available for inspection. Record their completeness and the archive generation observed when data collection starts. Under the project lock, authorize deletion only against a complete export of the current generation. Return eligibility and the reason in the owner’s read model. Treat older exports of unknown provenance as requiring a fresh export for deletion.

**Acceptance.** A transient read failure leaves the original downloadable and deletion unavailable. An export begun before archive, and one from before restore and rearchive, both fail the deletion gate. A complete export of the current archived state permits deletion.

Evidence: [`src/server/project-export.ts:70,108,228–278`](../src/server/project-export.ts#L70), [`src/server/project-delete.ts:34–56,72–84`](../src/server/project-delete.ts#L34), [`src/components/project-lifecycle.tsx:11,185–206,225–235`](../src/components/project-lifecycle.tsx#L11), [`tests/project-delete.test.ts:401–416`](../tests/project-delete.test.ts#L401).

### 2. High · Queued mail can leave an archived project

Archiving promises that jobs wait for restoration. The generic worker claim enforces this in SQL. The dedicated claimers for customer mail and test mail omit that predicate. Their dispatch checks read the project and check outgoing configuration and pause flags, but allow an archived project through. An audit fixture set the project’s archived timestamp after queuing an acknowledgement. The local SMTP receiver accepted the acknowledgement and the message record changed to sent.

**Refactoring.** Share project eligibility across claimers. Keep the special handling for uncertain delivery in the mail worker. Define the archive boundary for work already claimed and serialize the decision to start a handoff against archive. A message already accepted by a provider has different recovery requirements from one still queued.

**Acceptance.** Queue customer mail and a test send, archive the project and run the worker. Both remain queued and the transport sees zero calls. Restoring the project allows each eligible job to run once. Add a case that archives between claim and handoff.

Evidence: [`src/server/archive.ts:8–24`](../src/server/archive.ts#L8), [`src/worker/claim.ts:39–49`](../src/worker/claim.ts#L39), [`src/worker/jobs.ts:84–98,124–148,363–377,395–413`](../src/worker/jobs.ts#L84), [`tests/project-archive.test.ts:325`](../tests/project-archive.test.ts#L325).

### 3. High · An internal note reopens as a customer reply

The composer stores one plaintext draft per operator and ticket. On opening the ticket it restores the text, resets the audience to public reply and clears mentions. Switching tabs in the composer also reuses the same text. Sending uses the current audience. An operator can therefore resume a private note and send it to the customer. A Chrome check typed a note, reloaded the ticket and found the same text in the public reply field. Delivery still requires the operator to press Send.

**Refactoring.** Make audience part of the saved draft. Keep separate note and reply buffers, including note mentions, and identify the active mode programmatically for assistive technology. Existing drafts have no audience metadata. Restore those with an explicit audience choice before enabling send. Make browser storage optional so a blocked write or read cannot interrupt composing or fetching the ticket.

**Acceptance.** Type different text in both modes, navigate away, reload and return. Each mode restores its own text and recipients. A legacy draft requires an audience choice. With browser storage disabled, the ticket still opens and the operator can compose during the session.

Evidence: [`src/components/desk.tsx:432–457,681–684,817–829,1805–1836`](../src/components/desk.tsx#L432). The guarded storage access in [`src/components/pane-layout.tsx:28–46`](../src/components/pane-layout.tsx#L28) is an existing pattern.

### 4. Medium · Notifications can be delivered twice after a timeout

The transport reports an uncertain handoff before making an external send. The notification worker discards that signal, then retries on an exception. If the provider accepted a message before the connection broke, the next attempt can deliver a duplicate. A failure to persist success after acceptance produces the same ambiguity. The customer-mail worker already treats uncertain dispatch as an operator review case.

**Refactoring.** Reuse the transport outcome classification for notification mail. Persist whether a handoff may have begun, give uncertain outcomes a review state, and retry confirmed pre-handoff failures with bounded backoff. Apply the same distinction to recovery after a lost lease. Separately, generic claim recovery currently requeues an expired lease even after the attempt ceiling used by explicit retry has been reached.

**Acceptance.** Simulate lost acknowledgement after provider acceptance, worker death during handoff and failure before a connection opens. Assert one external handoff for ambiguous cases, a recoverable review record, and bounded automatic retries for safe cases.

Evidence: [`src/worker/transport.ts:43–65,127–148`](../src/worker/transport.ts#L43), [`src/worker/notification-mail.ts:99–117`](../src/worker/notification-mail.ts#L99), [`src/worker/jobs.ts:53–80`](../src/worker/jobs.ts#L53), [`src/worker/claim.ts:25–36,55–65,77–91`](../src/worker/claim.ts#L25).

### 5. Medium · The inbox can omit work counted by the overview

The server loads the first 250 tickets across the operator’s projects. The desk then filters that slice by project, tag, priority, category and list. Counts cover all eligible rows. With 250 older tickets in A, selecting B can show an empty list while B has waiting work. Loading more repeats the global query with a larger limit. After 2,000 rows the button disappears. The design explicitly requires counters and drill-downs to agree.

Search has a related ambiguity. From two characters onward the request includes the text and projects, while the result renderer bypasses the visible triage filters. A failed request can leave an unrelated inbox or the previous query’s hits beneath the new query. Ticket detail similarly reports a permissions error for a network failure.

**Refactoring.** Extract an inbox query shared by overview drill-downs, saved views and the REST reader. Apply scope, view and filters before pagination. Use a stable sort with an ID tie-breaker and a continuation cursor. Preserve the existing REST list default for clients. Define whether search is global or filtered and make the controls express that choice. Model loading, empty success, failure and retry explicitly. Keep a ticket access refusal distinct from an unavailable service.

**Acceptance.** Seed more than 2,000 older tickets in A and one waiting ticket in B. B’s waiting drill-down finds it on page one. Verify pagination without duplicates on equal sort keys. Change a successful search to one that returns 503 and assert that stale results disappear, retry is announced, and recovery preserves the query.

Evidence: [`src/app/page.tsx:34–43`](../src/app/page.tsx#L34), [`src/server/operations.ts:154–183,203–223`](../src/server/operations.ts#L154), [`src/components/desk.tsx:457–468,540–575,625–663,1308–1347,1409–1425`](../src/components/desk.tsx#L457), [`src/domain/paging.ts:3–4`](../src/domain/paging.ts#L3), `docs/design/ux.md` under “Home dashboard”.

### 6. Medium · Legacy MCP tools drift from their published operations

REST accepts a ticket list limit up to 2,000. The hand-registered MCP tool has no limit argument and explicitly passes the default, so an agent cannot request row 251 of an otherwise identical list. The capability ledger describes the limit on the shared operation. Its parity test checks that an MCP tool exists, without comparing accepted parameters or results. Breaking existing tool names or argument spellings would create a second compatibility problem.

**Refactoring.** Keep the route table as the owner of input constraints, command execution and error mapping. Give legacy tools thin adapters for existing argument names and defaults. Add the optional limit to the legacy input. Generate the mechanical parts of the capability ledger, retaining editorial notes for deliberate differences. Split the 2,895-line registry into feature-owned route lists composed once at startup. Assert unique methods, paths, operation IDs and tool names at assembly.

**Acceptance.** A shared fixture with 251 tickets gives matching REST and MCP results for the same explicit limit. Existing callers using `projectIds` and omitting the limit still receive the old default. Parity checks exercise argument validation and error payloads for legacy adapters.

Evidence: [`src/server/api/routes.ts:657–681`](../src/server/api/routes.ts#L657), [`src/server/mcp.ts:19–48,99–160`](../src/server/mcp.ts#L19), [`src/domain/paging.ts:3–4`](../src/domain/paging.ts#L3), [`docs/capabilities.md:10`](../docs/capabilities.md#L10), [`tests/capabilities.test.ts:8–15,55–70`](../tests/capabilities.test.ts#L8).

### 7. Medium · Parallel integration tests can delete each other’s fixtures

The managed-agent suite deletes every connection with direction `knowledge` before a test. The issue suite creates its GitHub connection with that direction and retains the ID across tests. In the macOS run, nine issue tests failed with missing-connection or foreign-key errors. The unscoped delete is a concrete interference path. The failed run did not trace the identity of the deleting transaction.

**Refactoring.** Scope fixture cleanup to the owning project or generated IDs. Apply this rule to shared-table setup and teardown. Keep parallelism enabled to exercise isolation. Report coverage with its actual boundary: the 90% thresholds include domain and server code, while worker, app and component paths depend on other checks.

**Acceptance.** Run the issue and managed-agent suites concurrently on a clean database, repeat with different worker schedules and verify a sentinel knowledge connection belonging to another project survives. Include mail recovery and draft-audience regressions in the corresponding worker and browser suites.

Evidence: [`tests/agent-runner.test.ts:807–819`](../tests/agent-runner.test.ts#L807), [`tests/issues.test.ts:197–206`](../tests/issues.test.ts#L197), `vitest.config.ts:7–14`.

### 8. Medium · A reminder can belong to the previous waiting cycle

Scheduling records the waiting-cycle timestamp in the deduplication key. Dispatch validates only that the ticket is currently waiting and reminders are enabled. If the customer replied and staff subsequently started a new wait before the old queued job ran, the previous reminder can arrive early in the new cycle.

**Refactoring.** Carry the expected waiting timestamp as typed job data and compare it to the ticket at dispatch. Give superseded reminders a terminal skipped outcome. For existing jobs, derive the cycle only when the stored identifier is unambiguous.

**Acceptance.** Queue the first reminder, reopen the ticket, start a second waiting cycle, then dispatch. The old reminder produces zero handoffs and the second cycle remains eligible on its own due date.

Evidence: [`src/server/auto-resolve.ts:74–89,108–124`](../src/server/auto-resolve.ts#L74), [`src/worker/jobs.ts:141–165`](../src/worker/jobs.ts#L141).

### 9. Low · Portal upload guidance omits the per-file limit

The default limits permit ten files and 30 MiB in total, with 15 MiB per file. A single 16 MiB file fits the displayed allowance and is refused on submit. The portal page passes count and total to the form, while the server combines those with a separate per-file rule.

**Refactoring.** Derive one upload policy containing count, per-file bytes and total bytes. Render both size limits in English and German and identify the failing file before upload. Keep server validation authoritative. Use MiB consistently in both locales. The existing backend test already covers different per-file and total limits ([`tests/portal.test.ts:840–855`](../tests/portal.test.ts#L840)).

**Acceptance.** With a custom 2 MiB per-file and 8 MiB combined policy, one 3 MiB file gets a specific per-file message. Several individually valid files exceeding 8 MiB get the combined-limit message.

Evidence: [`src/domain/limits.ts:8–15,60–67`](../src/domain/limits.ts#L8), [`src/server/portal.ts:349–365`](../src/server/portal.ts#L349), [`src/app/portal/[token]/page.tsx:69`](../src/app/portal/[token]/page.tsx#L69), [`src/components/portal.tsx:196–209`](../src/components/portal.tsx#L196).

## Delivery sequence

| Order | Change and ownership | Completion criterion |
|---|---|---|
| First release | Lifecycle owner fixes export eligibility. Worker owner fixes archive handling. Desk owner fixes draft audience. These changes can proceed independently. | Regression cases 1–3 pass, including legacy drafts and exports. |
| Next release | Worker owner unifies outcome and waiting-cycle checks. Test owner isolates shared fixtures. Desk and API owners implement the filtered reader together. | Cases 4, 5, 7 and 8 pass with isolated services. |
| Following increments | API owner migrates legacy adapters one at a time. Portal owner exposes the complete upload policy. | Existing clients retain their argument names and defaults. Cases 6 and 9 pass. |

Extract responsibilities as these changes land. From the 2,014-line Desk, move the audience-aware composer first, then search and list loading. From the 1,860-line operations module, move ticket reads alongside the new query and leave existing exports as compatibility shims during migration. Measure the overview on representative data before optimizing it. Its calendar adjustment currently fetches candidates per configured project and computes business time per ticket and elapsed day ([`src/server/operations.ts:241–270`](../src/server/operations.ts#L241), [`src/domain/business-hours.ts:116–143`](../src/domain/business-hours.ts#L116)). No production latency or throughput measurements were available.

One inexpensive documentation correction belongs in the same release. The README says no AI task calls a model and no real provider has been tested. The provider implementation calls `generateText` and the repository records dated qualification runs. Link the README status to that evidence and keep deployment acceptance distinct from implemented capability. See `README.md` under “Status”, [`src/server/ai-provider.ts:106–113`](../src/server/ai-provider.ts#L106) and `docs/qualification/m4-ai-fixtures.md`.

## Verification and limits

| Check on the audited tree | Result |
|---|---|
| TypeScript, ESLint, Prettier and English/German catalog validation | All four passed on macOS with Node 26.13.1. |
| Full Vitest suite, four workers, disposable PostgreSQL 18, Silo and GreenMail | Linux with Node 26.11.1 passed all 1,279 tests in 106 files. A focused Linux rerun of the issue and extraction-sandbox suites passed all 28 tests. |
| Same full suite on macOS | 1,260 passed and 19 failed. Ten failures involved extraction or image-reading paths and nine involved missing issue connections. Linux passed both groups. The platform-specific extraction failures still need diagnosis if host-native macOS testing is required. |
| Updater control API | All 16 Node tests passed. |
| Targeted Chrome journeys | Light and dark sign-in axe scans passed. The keyboard and pointer test for pane resizing, collapse and persistence passed. A temporary browser assertion reproduced finding 3. The browser harness used a local Next development server and disposable data. |
| Targeted integration probes | Two additional checks in a temporary checkout reproduced findings 1 and 2 with disposable storage and a local SMTP receiver. |
| Production dependency audit | The package registry reported 13 moderate and two low advisories, including Next.js advisories for the pinned 16.4.3. That result exceeds the repository’s moderate-severity CI threshold. Triage the dependency updates separately from the nine application findings. |

The refactoring priorities combine observed outcomes and source tracing. Findings 4–6, 8 and 9 were traced in the audited code. Finding 7 combines the observed macOS failures with fixture inspection. UX verification sampled Chrome, the sign-in flow and an authenticated ticket. The full three-browser matrix, screen-reader interaction, moderated usability sessions, production build and load qualification remain outside this evidence. In particular, the successful sign-in scans establish only the automated rules exercised on those two screens.

For broader UX validation after the fixes, give an operator three tasks: locate a waiting ticket in a busy multi-project inbox, resume an internal note without changing its audience, and recover from an interrupted ticket search. Record completion, wrong-audience attempts and whether recovery preserves the operator’s place. Run each task with keyboard-only input and at a narrow viewport.

## Remediation

The table maps the original findings to the working-tree implementation. The line references above describe the audited baseline.

| Finding | Change |
|---|---|
| 1. Project deletion | Migration 0048 records the archive generation and export completeness. Deletion checks both under the project lock and verifies that the ZIP exists. The owner sees the eligible export or the reason a fresh export is required. Existing export files remain downloadable. |
| 2. Outbound mail after archive | Customer mail, test mail and notification mail share project eligibility. Archive and permission to begin provider handoff acquire the same project lock. The worker can finish a handoff that already crossed that boundary. |
| 3. Draft audience | The composer owns its editing and dispatch controls. It keeps separate reply and note buffers, restores note mentions, and asks the operator to classify older drafts. Blocked browser storage falls back to session memory. |
| 4. Delivery retries | A durable handoff marker distinguishes uncertain mail from work safe to resume. An uncertain handoff or legacy mail lease in doubt enters review. Lease recovery respects the attempt ceilings. |
| 5. Inbox and search | The server applies scope, view, triage filters and text before paging, in a stable order with an ID tie-breaker. Overview drill-downs share the same conditions. The desk shows a retryable error for a failed list or ticket request. |
| 6. REST and MCP | Feature route lists assemble into one registry with uniqueness checks. Legacy MCP tools preserve their established names and derive their contracts from the corresponding REST routes. Explicit ticket limits now work for both clients. |
| 7. Test isolation | Managed-agent cleanup uses the fixture project. The isolated reader resolves its entry point before setting the single-file Node permission, which allows the same tests to run through macOS temporary-directory symlinks. |
| 8. Waiting cycles | A queued reminder carries its expected wait timestamp. A later waiting cycle causes the old reminder to be skipped. |
| 9. Portal limits | The portal renders and enforces the same size and count policy as the server. It identifies an oversized file and distinguishes it from exceeding the combined limit. |

The dependency update covers Next.js, the Hono dependencies of the MCP SDK, and the XML parser used by SSO. The README now points to the existing model-provider qualification records. Apply database migration 0048 before starting code that reads export eligibility.

### Remediation verification

- The complete Linux run passed 1,298 tests in 106 files and reported 92.05% branch coverage. The focused follow-up on the final export and reminder changes, route assembly, and REST/MCP parity passed all 72 tests in six suites.
- The production build passed with Next.js 16.4.5. The dependency audit reported no known production dependency advisories. The Drizzle consistency check passed.
- The browser validation covered selected Desk, Portal and project lifecycle journeys in Chrome and WebKit on macOS and Firefox on Linux. The targeted regressions exercised keyboard selection at a 390-pixel viewport, interrupted search and ticket requests, persisted draft audiences, guarded deletion and portal upload limits.
- The full native macOS run passed 1,297 tests. One requester-erasure test exceeded its five-second timeout. The isolated erasure and extraction-sandbox rerun passed all 17 tests with a 20-second timeout. Type checking, ESLint, formatting and the English/German catalog check passed.
