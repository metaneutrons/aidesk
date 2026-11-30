# Shared operator workspace

The existing web desk and API support first outbound mail, scoped recipient search, ticket reply drafting and idempotent sends. Extend them for a single operator who moves between projects and clients. Keep model credentials, prompts, rules and delivery in the project backend. This plan covers the public server and web work.

## Design requirements

- Backend capabilities are additive and optional. Existing operations keep their supported behavior so older installations can continue using them.
- The server authorizes every operation against the authenticated operator and instance/project membership. A client-side project filter never grants access.
- Project-owned credentials, prompts, review policy, delivery rules and editable project settings stay in the project backend. Clients do not copy these rules into local policy.
- A human's unsent composition is distinct from an approval draft. Both retain revisions so concurrent edits can be detected and resolved.
- Clients identify a project and ticket with an instance-qualified identity because IDs may repeat across installations.

| Phase | Backend acceptance | Web frontend acceptance |
| --- | --- | --- |
| M1 Contract and pairing | Advertise optional capabilities. Issue expiring single-use device challenges bound to an authorized human and instance. Race two exchanges, accept one, revoke the resulting session and reject reuse. Check generated OpenAPI against the previous supported contract. | From an authenticated session pair an additional device using a scannable QR, manual code and Mac link. Expose expiry, cancellation and device revocation. |
| M2 Queue and attention | Return a stable, filtered next action with reason and due time. Restore deferred tickets at their deadline. Own the editable project badge/color and stale-draft threshold (24 hours by default). Unadopted AI suggestions do not become overdue. | Open the next ticket across authorized projects of the instance. Scope Send & Next to the current filter. Use a short colored project badge plus ticket number, with text/icons for urgency. Distinguish due reminders and forgotten drafts in all list/detail views. |
| M3 Compose and intelligence | Support revisioned human drafts before and after ticket creation. Add project-scoped first-email AI and full/selected-text revision. Resolve editable project prompts and existing review/direct policy server-side. Retry across clients with the same key and prove a single mail job. | Implement a quiet editor with basic formatting, explicit sending identity, project recipients or a new address, AI preview and undo. Configure AI prompts, draft age, suggestions and badge only in web project settings. |
| M4 Continuity and qualification | Deliver recoverable changes and device-scoped notifications with per-user permissions, deduplication and revocation. Preserve concurrent edits for resolution. Cover reversible rollout, old clients and temporary disconnection. | Resume a mobile draft in the browser, edit it offline, resolve a conflict and continue on desktop. Verify browser push opt-in, keyboard/screen-reader operation and an explicit send before selecting the next ticket. |

## API compatibility

`docs/api/openapi.json` is the committed public contract generated from the server API. Every change to it must pass the API compatibility workflow. The workflow compares the pull request candidate with `github.event.pull_request.base.sha`, the immutable target-branch commit recorded when the pull request event was created. That snapshot is the previous supported contract for the comparison; the workflow does not resolve a branch name that could move during the run. A compatibility error blocks the change.

Deliver additive backend capabilities before enabling each client. Record implementing pull requests, evidence and unresolved compatibility limits before accepting each milestone.

Track each workstream through its epic and milestone issues.

## Backend contract

- Discover the server at `GET /api/v1/client-capabilities`. Protocol 1 covers the additive workspace routes. An older server may return 404 or 401 here. Feature flags apply per installation. The work queue is ordered within that installation. Clients combining installations use each advertised instance ID as the final source tie-breaker.
- Start pairing in the signed-in browser. The response contains a one-use code, the pinned server origin, the operator shown in the pairing confirmation, and the expiry. Send the code only to that origin over HTTPS. Store the exchanged credential in the system credential store. Paired device credentials have access to the operator's scoped workspace routes. Account and project administration require a browser session.
- Keep the queue response's snapshot timestamp with its opaque cursor. When a cursor expires, request a new first page. Ticket and draft reminders become eligible at their deadline. Recheck the live ticket before editing or sending from a cached page.
- Save a first-email, reply or note draft using a client-generated UUID and `expectedVersion: null`. Pass the returned version on every subsequent write or discard. A stale write returns HTTP 409 with the current server draft. Keep unsynced local text for comparison. Use `GET /api/v1/me/drafts/changes` after reconnect. Apply changed rows and use `activeIds` to remove entries from the cached server snapshot while preserving pending local edits. A reset replaces the server snapshot. Synchronization only changes drafts. An explicit send reuses the existing reply/outbound routes and the same idempotency key after a lost response.
- Configure labels, color, inactivity threshold and prompts from the browser via `/api/v1/projects/{projectId}/operator-settings`. The settings update and the configuration document use the same optimistic version. Auto-preparation is off by default. Both first-email generation and reply generation use the configured reply profile and its limits. Rewrite requests can carry a half-open UTF-16 selection. Apply a preview only to the editor context that produced it. Untouched automatic previews are separate from human compositions.
- Push notifications carry a workspace refresh signal. Each browser and paired Apple device opts in independently. Configure `VAPID_SUBJECT`, `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` for Web Push. Configure `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_PRIVATE_KEY` and `APNS_TOPIC` for APNs. Use `APNS_ENVIRONMENT=sandbox` only for development credentials. The capability response carries the VAPID public key for browser subscription. In-app notifications remain available without either transport.
- Apply the additive migrations before turning on workspace features. Set `OPERATOR_WORKSPACE_ENABLED=false` on the web service and worker to suspend new workspace operations, automatic drafting and push delivery during a rollback. Existing browser/device credentials retain their established operations and revocation remains available. Keep the added tables in place so saved drafts and device revocations survive rollback.
