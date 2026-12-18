# Development handoff

Current slice: Docker development foundation. Execution and qualification remain
owned by [M1 #2](https://github.com/metaneutrons/postaingang/issues/2) and
[M5 #6](https://github.com/metaneutrons/postaingang/issues/6); the product authority is
the [initial plan](plans/initial-product.md). This slice does not close a milestone.
The [local implementation handoff](handoff-local.md) supplies checkout/start
commands, migration boundaries and the next agent's continuation prompt.

## Data and configuration

PostgreSQL holds projects, explicit project/action memberships, tickets, Markdown
messages, connection definitions, durable jobs, audit, identities and sessions.
Private S3 storage is prepared for original mail and attachments. In Docker it is
PGSTY Silo (`pgsty/silo`, an AGPL-3.0 MinIO fork run as a separate service and
used only through the S3 API); blobs are not stored in the Next.js runtime
filesystem. The development stack uses Silo's root credentials as the
application's S3 key pair; a production deployment needs a scoped key and policy.
Production storage/encryption/authentication root settings are deployment
variables listed in `.env.example`.

Project creation and UI locale preferences persist through the application API.
Inbound/outbound connection records are independent. The development bootstrap
assigns a Mailpit SMTP connection explicitly to each example project. Production
connection management, provider setup and full project email design remain open.
SSO provider configuration is encrypted through the server database adapter.
Service tokens are hashed; sessions follow Better Auth's persisted session model.

Next.js 16.4 / React 19.3, Tailwind 4.3 / Base UI, Drizzle / PostgreSQL 18,
Better Auth 1.7 with OIDC/SAML plugin, next-intl, React Email rendering, Zod and
the MCP SDK form the foundation. Native build/install scripts remain enabled.
TypeScript stays on `~6.0` because the gitrepo standard and typed ESLint peer
range require it. Next's web project overrides the base module settings with
ES modules/bundler resolution; the strict base flags remain enabled.
Framework ambient types are explicit so a clean checkout can typecheck before
Next generates `next-env.d.ts`. That generated file stays ignored: switching
between development and production output folders must not dirty the checkout.

The pnpm override of the legacy Drizzle loader's esbuild dependency addresses
GHSA-67mh-4wv8-2f99. It is an explicit compatibility boundary: frozen installation,
Drizzle generation, auth, tests and framework build must remain qualified when
the override or parent package changes. No advisory is suppressed.

## Single sign-on

Operators sign in through SSO providers registered by an owner. Better Auth's SSO
plugin handles OIDC (authorization code with PKCE and a database-backed,
single-use state; no OIDC nonce) and SAML (signed assertions required, issuer,
audience, destination, InResponseTo and time checks, and a one-time assertion ID
cache against replay). Provider configuration, including client secrets, is stored
encrypted (`encryptedText` columns); OAuth tokens are encrypted as well, and the
development OIDC provider requests no `offline_access`.

SSO creates no aidesk users unless an owner allows it for a provider (see "Creating operators through a
provider" below). An IdP account reaches aidesk when an operator with the same, verified email exists; the
plugin links the account when the provider's domain is verified and the email domain matches. The plugin has
one switch against creating users for the whole installation (`disableImplicitSignUp`), which can be
overridden by an unauthenticated `requestSignUp` flag for OIDC; the auth route therefore refuses any
`/sign-in/sso` request carrying that flag, and the switch stays open while the decision is taken per
provider in a user hook (`src/server/sso-provisioning.ts`). Project access still comes only from explicit
grants, and a disabled operator or a revoked session loses access immediately.

Provider domains are verified through DNS TXT records in production. The
development bootstrap (`scripts/dev-sso.ts`) registers the local Keycloak realm as
`keycloak-oidc` and `keycloak-saml` through the plugin API as the development
owner, marks the reserved `.test` domains verified, and provisions the two test
operators. Better Auth fetches only from public hosts unless an origin is trusted;
the development stack trusts the Keycloak origins through
`BETTER_AUTH_TRUSTED_ORIGINS`. Keycloak's realm descriptor always requests signed
AuthnRequests, so the SAML provider is registered with the IdP entity ID and
signing certificate instead of the metadata XML.

Browser tests in `tests/e2e/sso.spec.ts` create per-run IdP accounts through the
Keycloak admin API from the host and cover OIDC and SAML sign-in, a replayed OIDC
callback and SAML response, refusal of an unprovisioned IdP user, the sign-up
flag, revoked sessions and disabled operators. Production IdPs, owner recovery
with MFA and SSO on a Vercel deployment are not qualified yet.

## Owner setup and recovery

Owners are the only operators with a local credential, a password plus TOTP. It is
their way in when the identity provider is unavailable; everyone else signs in
through SSO. Password sign-in is refused for anyone who is not an active owner
with TOTP, with the same response as a wrong password. The generated development
owner is the one exception, so the private stack works without an authenticator.

The first owner is claimed once at `/setup` with the deployment secret
`OWNER_CLAIM_TOKEN`. Step one checks the token and prepares TOTP: the secret and
ten backup codes are shown once and kept encrypted for ten minutes as a pending
claim. Step two creates the owner only with a valid TOTP code, so an owner never
exists without a second factor. An advisory lock serialises concurrent claims;
once an owner exists, the setup endpoints refuse every request. The claim and
every recovery sign-in (TOTP or backup code) are written to the audit log. Remove
`OWNER_CLAIM_TOKEN` after the claim. The setup asks for the password twice.

An owner who lost the password sets a new one at `/recover` (a link on the sign-in with a password).
The page needs `OWNER_RECOVERY_TOKEN` (32 characters or more, a secret of the deployment that can stay
set; without it the recovery does not exist, and the claim token does not work for it). Step one takes
the token, the address and the new password (twice) and prepares a pending recovery, kept encrypted for ten
minutes; step two needs a code of the authenticator or an unused backup code and sets the password.
The sessions of the owner end, a used backup code is spent, a lock of the second factor is lifted, and
`owner.password_recovered` is written to the audit log. The answers do not tell whether an address belongs
to an owner (a wrong address, an operator and an owner whose second factor is off are refused like a wrong
code), a pending recovery allows five wrong codes, and ten recoveries can start in an hour. An owner
who has lost the password and the second factor has no way back in the product: the person who runs
the deployment has to set a password in the database.

Active owners can register **passkeys** in Settings with a fresh session. The sign-in page
accepts discoverable passkeys directly with device user verification. After a password,
the passkey must belong to the same owner and consumes the pending second-factor step.
Authenticator codes and backup codes remain available after the password.
A successful sign-in writes `owner.recovery_sign_in` with the method `passkey` to the audit. The relying
party is the host name of `APP_URL`: a change of `APP_URL` to another host makes the registered passkeys
unusable until they are added again. The routes are those of the passkey plugin of Better Auth under
`/api/auth/passkey/*` and the status route `/api/auth/owner-passkey/status`; they are not part of the REST
definition.

TOTP comes from Better Auth's two-factor plugin. aidesk refuses `trustDevice`,
which would skip TOTP for 30 days, and blocks enabling or disabling TOTP over the
API. Backup codes work once. Known limitation: the plugin does not remember used
TOTP codes, so a code can be reused within its 90-second window by someone who
also knows the password. Further owners, re-enrolment after a lost authenticator
and owner management are not implemented yet.

### Identity providers in the settings

The owner registers, lists, edits, proves, tests, switches off and on, and deletes identity providers in the settings
("Identity providers") and over REST (`/api/v1/sso-providers`, owner only, not offered to MCP). The plugin of the
sign-in does the protocol; this layer (`src/server/sso-providers.ts`) calls it on the server with the session of the
owner and adds what the plugin does not have. The routes of the plugin under `/api/auth/sso/...` stay as they are
and stay owner-only, so registration through the API keeps working.

- **Registration** takes an identifier (lower case, at most 44 characters, because the record of the proof carries it),
  the issuer, one domain and either an OIDC client (id, secret, optional discovery address) or a SAML provider (sign-in
  address, certificate). The plugin reads the discovery document of an OIDC provider and refuses an address that is not
  public unless its origin is in `BETTER_AUTH_TRUSTED_ORIGINS`. The answer of the plugin holds the secret of the
  client; it is never returned or written to the audit. It is stored encrypted, as before.
- **Proof of the domain.** Until the domain is verified a provider signs nobody in (the plugin refuses sign-in, callback
  and answer). `POST .../domain-record` gives the text record to create (`_better-auth-token-<id>.<domain>` with the
  value `_better-auth-token-<id>=<token>`), and `POST .../verify-domain` looks for it (`verified`, `record_missing`,
  `request_first`, `already_verified`). A new domain asks for a new proof.
- **Test.** `POST .../test` signs nobody in. For OIDC it reads the discovery document, compares its issuer with the
  registered one, checks that it names the authorization and token endpoints and the keys, and reads the keys; for SAML
  it reads the certificate (a certificate that ends within 30 days fails) and asks the sign-in address. A provider on a
  private address is read only on the development stack. A real sign-in is tested by signing in.
- **Switching off.** The plugin has no switch, and it refuses a provider whose domain is not verified. Switching off
  stores the provider in `sso_provider_state` with whether its domain was verified and sets the domain to not
  verified; switching on gives that back, so a domain that was never proved stays unproved. The operators stay linked.
  A proof does not switch a provider on (409). The routes of the plugin are not told of the switch: `verify-domain` of the
  plugin itself verifies a provider that is off, which this layer then shows as off but verified; switch it off again.
- **Operators.** The list names, for each provider, the operators who are linked to it, which is the operators who have
  signed in through it. Every sign-in through a provider is an audit entry `operator.sso_sign_in` with the provider when
  the route names it (the callback of one provider and the SAML answer do). Deleting a provider deletes those links, so
  the operators lose that way in; the identifier has to be typed. The audit entry of the deletion names how many.
- **Creating operators through a provider.** Off for a new provider; an owner turns it on per provider
  (`POST .../provisioning` with `enabled`, table `sso_provider_provisioning`). The plugin then creates an operator
  for a person who signs in through that provider and has none, and only when all of this holds: the sign-in came
  back through the address of that provider (`/sso/callback/<id>` or the SAML answer of `<id>`; the shared callback
  names no provider and creates nobody), the provider is switched on, its domain is verified, and the address of the
  person is in that domain or below it. Anything else that makes the plugin create a user is refused, which also
  covers a domain that was changed and is not proved again yet. The new operator is not an owner, has no
  membership and sees no project until one is granted; the name comes from the provider. The creation is an audit
  entry `operator.sso_provisioned` with the provider, the setting is `sso_provider.provisioning_on` and
  `.provisioning_off`, and deleting the provider removes the setting. Whoever the provider lets in with an
  address of its domain gets an operator, so this is meant for a provider whose users are the people of that
  domain; it is not a way to restrict by group.
- **Audit.** `sso_provider.register`, `.update` (the names of the fields, never a secret), `.verify_domain`, `.test`,
  `.disable`, `.enable` and `.delete`, as entries of the installation.

Not covered: several domains for one provider, organizations and private-key authentication of the plugin; a change of
the issuer or the client id (the plugin refuses it for a provider that operators are linked to; register a new one);
the success of the proof against a real DNS is done by the plugin and is covered in the tests by replacing the function
that asks the DNS.

### Usage in the settings

"Usage" in the settings (`GET /api/v1/projects/{projectId}/usage?days=`, 1 to 90 days, default 14; for the right to read
the configuration, not offered to MCP) shows what a project has used, for the days up to today in UTC:

- **AI** by day and task: the calls with how they ended, the input and output tokens that the provider counted, what was
  charged against the budget and what is left of it. The budget shown is the one the profile has now; a budget changed
  earlier is not kept, and a task without a profile has none.
- **Mail** by day: what customers sent, and what was sent to them (a reply that is delivered, not a note and not a mail that
  waits or failed).
- **Storage**: the stored files and their bytes (a file that was refused is not stored and not counted) and the raw mails.
  This is the state now, not a history.

An archived project can be read too. Nothing is shown of another project.

### Branding of the customer page

A person who may change the configuration (`config.write`) brands the customer page of a project in the settings
("Customer page of ...") or over REST (`/api/v1/projects/{id}/portal-branding`, and `.../logo`; not offered to MCP; a
person who may read the configuration sees it, an agent changes nothing). Four fields, each of which can be left empty
and then is not shown: a **name** and a **line of text** (plain text, 80 and 300 characters) above the conversation, the
**colour** of the buttons, and the **language** of the page. The text on the colour is black or white, whichever has
the higher contrast (WCAG 2), so every colour that is six hexadecimal digits gives a readable button; the colour is used
for the buttons and the line under the header and for no text. A project that fixes the language gets it for every
visitor; without it the language of the browser decides, as before. The own wording of the texts of the page (see the
texts) is chosen by the language that the page has.

The **logo** is a PNG, a JPEG or a WebP of at most 256 KiB, sent as base64. Its type is decided by its first bytes and
not by what the sender says; SVG is refused because it can carry script. It is stored as `branding/<project>/<sha256>`
and named by `portal_branding.logo_key`, so the sweep of the storage keeps it, a replaced logo removes the old object,
and deleting a project removes the prefix. The page shows it through `/api/portal/logo/<token>`, which needs a link
that works on that name and answers 404 for every other reason, with `nosniff` and a content security policy that
allows nothing. The audit entries (`portal_branding.update`, `.logo_set`, `.logo_remove`) name the fields, and for the
logo the type, the size and the hash, never the text or the image. The export of a project contains the branding and the
logo.

The mails of a project have their own design; the branding of the page does not change them.

## Operator administration

The Settings view lists operators. Owners add operators by name and email and
disable or re-enable them; owners themselves and the caller cannot be disabled
there, and disabling ends the operator's sessions. An added operator signs in
through SSO with that email: the identity provider account is linked when the
provider's domain is verified and the email domain matches. A provider that an
owner has allowed to create operators makes one for a person of its domain who
signs in and has none.

Project access is set per project with the roles No access, Read, Respond and
Manage, or kept as Custom. Only people who manage a project change its access, and
never beyond the actions they hold there; owner status alone gives no project
access. Changes are audited. The same view issues and revokes service tokens for
projects where the caller has `agent.manage`. REST offers the same operations
(`/api/v1/operators`); MCP does not, as recorded in the capability ledger.

### Single rights and groups

The role of an operator in a project (No access, Read, Respond, Manage) is a preset of actions. Under "Single rights"
in the same cell a person who manages the project ticks the actions one by one; the role then reads Custom. An action
that the person does not hold is shown and cannot be ticked. Setting the rights of an operator replaces them, and
drops what the caller cannot give, as the role does.

A **group** belongs to one project (`operator_group`, with members in `operator_group_member`). Every member holds its
actions in that project besides what their own membership gives. People who manage the project make, rename, change,
fill and delete groups in the settings ("Groups of ...") and over REST (`/api/v1/projects/{id}/groups`, not offered to
MCP). Rights are read through `src/server/grants.ts` (`grantsOf`, `actionsOf`, `peopleWith`), which `identify`, the
check of a dispatch in the worker, the list of people a ticket can be assigned to, and the right to restore an
archived project all use; nothing else reads the memberships alone to decide what a person may do. The rights of an
archived project are reduced to reading, groups included.

Nobody gives, or takes away, more than they hold. A group can carry only actions the caller holds. A group whose
actions reach beyond what the caller holds is left alone by that person: they cannot rename, change or delete it, nor
add or remove its members. A change of the actions has to be within the old and the new actions. A group name is
unique in a project. The list of operators shows, for each person, the own grants, the groups of the managed
projects and what they hold altogether (`effective`). Audit entries: `group.create`, `.update` (with the actions
before and after), `.delete` (with the number of members), `.member_add` and `.member_remove`. A project export
contains its groups with their members.

Not covered: a group across several projects (a person who belongs to groups in several projects is in each
separately), nesting of groups, and a time limit on a membership.

### Inviting an operator

A person who manages a project adds an operator by name and address in the settings ("Invite an operator") or over REST
(`POST /api/v1/projects/{id}/invitations`, not offered to MCP). An address that belongs to nobody gets an account, as
when an owner adds an operator; an address that belongs to an operator gets the actions added to what they hold in
the project, never less, and keeps its name. An operator who is switched off is refused (409); an owner enables them
first. The rights are limited to what the caller holds (403) and cannot be empty.

The person is told by mail unless `sendMail` is false. The mail is a `mail.test` job with an invitation, so it goes out
through the outbound connection of the project, once, and is looked at again when the worker sends it: it is not
sent when the inviter no longer manages the project, when outgoing mail is paused, or when the connection is no longer
the project's. The answer says `queued`, `skipped`, `no_connection` or `paused`, and `mailId` is followed at
`GET /api/v1/test-mails/{id}`. The text has no password and no link that signs in: the person signs in like every
operator, through the provider of their organization. The answer says `canSignIn: false` when no provider with a
verified domain exists for the address, so that nobody waits for a mail that cannot lead anywhere. A project takes at
most 20 invitations a day (429). Every invitation is the audit entry `operator.invite` with the address, the actions,
whether the account was created and what became of the mail.

### Display name and signature

Each operator sets a name that customers read and a signature in the settings ("Your profile") or over REST
(`GET` and `PUT /api/v1/me/profile`, for the person themself, not offered to MCP). An empty value removes it, and the
name of the account is used then. A reply that a person writes is stored with that name as its author and with the
signature after the text (a blank line between): the stored message is what the mail, the customer page and the
thread show, so all three agree. A note carries the name but not the signature, because no customer reads it. The
draft of an agent and a draft that a person sends carry neither: the person who sends it did not write it. A
signature changed later does not change replies that were sent. Nobody sets the profile of another person, also not
an owner or a manager. The audit entry `operator.profile` names the fields and never their text.

The profile also holds a time zone (`timeZone`, an IANA name such as `Europe/Berlin`, or `null` for the zone of the device).
The desk shows every time it formats (the lists, the audit, the reminders, the notifications) in that zone: the page gives it
to the client through `TimeZone` (`src/components/time-zone.tsx`), and a place that formats a time spreads `useZone()` into
the options of `Intl.DateTimeFormat`. The language of the interface is chosen next to it in the navigation (`POST /me/locale`).
The customer page and the sign-in pages do not use it. Business hours of a project have a zone of their own.

### Your sign-in and the open sessions

"Your sign-in" in the settings shows an operator how their account can be signed in to, and where it is signed in now.
`GET /api/v1/me/sign-in` answers whether the account has a password (only owners may use it), a confirmed authenticator app,
how many passkeys it has and which identity providers it has been used with; nothing of a secret. `GET /api/v1/me/sessions`
lists the live sessions of the person, newest first, with the browser as it said it (cut at 200 characters), the address the
session began from, its end, and a mark on the session that asks (read from the cookie). `POST /api/v1/me/sessions/{id}/end`
ends one other session (the session that asks is left by signing out and answers `409`; the session of another person or one
that does not exist answers `404`), and `POST /api/v1/me/sessions/end-others` ends all others. Each end is the audit entry
`operator.session_end` with the scope and the number, and no device. The same functions serve the desk and the API; an agent
gets none of them. Passkeys are added and removed in "Passkeys" of the owner (P8), and a lost password is recovered through the
way back of the owner; changing the password while signed in is not offered.

### Saved views of the inbox

An operator saves the filters of the inbox as a view: a name, the list (`inbox`, `overdue`, `reminders`, `waiting` or
`resolved`), projects, a tag, a priority and a category (`src/domain/views.ts`, `src/server/views.ts`, the choice "Views…" in the
top bar of the desk). A choice applies the filters; "Save the filters as a view" saves the current ones; a chosen view can be
updated with the current filters, made the view that the desk opens with, or deleted. The desk opens with that view when it is
opened without a link to a ticket (a link to a ticket always shows the ticket). REST: `GET/POST /api/v1/me/views`,
`PUT /me/views/{id}`, `POST /me/views/{id}/delete` and `POST /me/views/{id}/start` with `{ "start": true|false }`; every answer is
the whole list. At most 20 views for a person, and a name is used once for a person in any case (`409`). The views are the
person's own: nobody sees or changes those of another (`404`), agents have none, and nothing is audited.

A view is a filter of what the person may read anyway, never a grant. A project that is named when saving must be one that the
person may read (`400` otherwise, the same for one that does not exist). What a view shows is read through the grants of that
moment: a project that the person may not read any more is left out of `projects`, and a view that named projects and has none
left says `restricted: true`, shows nothing and is not applied (it cannot be chosen, and as the start it is skipped). The stored
projects are not changed, so the view works again when the access comes back. A view of no projects is every project that the
person may read.

### Layout of the inbox

The ticket list and the conversation have a handle between them (a window splitter, `role="separator"`): dragged with a pointer,
moved with the arrow keys (16 px, 64 px with Shift), set to the smallest and the largest width with Home and End, hidden with Enter
and returned to the usual width of 350 px with a double click. The width is between 260 px and 560 px, and the conversation keeps at
least 400 px. The list is hidden and shown again with the button at the left of the title of the list views. Below 761 px the
list and the conversation take turns, and neither the handle nor the button is shown. The arrow
keys, Home and End also move the focus from row to row of the list.

The width and whether the list is hidden stay in the browser (`localStorage`, key `aidesk:layout`, `src/domain/pane-layout.ts`), not
in the profile: a width that fits a large monitor does not fit a laptop, so it is a setting of the device like the theme. A script in
the head of the page applies the stored layout before the first paint, so the page opens with it and does not jump. A value that is
not valid is ignored field by field. The tools of a ticket (assignee, tags, reminder, link) are closed behind "Details" unless the
window is at least 1,100 px high.

## Remote MCP over HTTPS

The development stack serves the app through Caddy at `https://localhost:8443`
with certificates from Caddy's local CA. Clients verify them against its root
certificate; `sh scripts/dev.sh https-ca` prints it. The MCP endpoint is
`/api/mcp` (stateless Streamable HTTP) and needs a project-scoped bearer token.

People with `agent.manage` on a project issue tokens through `POST
/api/v1/projects/:id/agents` (`name`, `actions`, `expiresInDays` up to 90) and
revoke them with `POST /api/v1/agents/:id/revoke`. A token never gets an action
its issuer lacks or `agent.manage`, agents cannot issue tokens, the value is
returned once and only its SHA-256 hash is stored, and issue and revoke are
audited. A settings UI for tokens is M3 work.

Claude Code was qualified as a real remote client: with a token for one project it
saw only that project and its tickets; without the root certificate and after
revocation it had no aidesk tools. To repeat it, export the certificate and add
the server with the token in a header:

```sh
sh scripts/dev.sh https-ca > .local/https-ca.crt
NODE_EXTRA_CA_CERTS=.local/https-ca.crt claude mcp add --transport http aidesk https://localhost:8443/api/mcp --header "Authorization: Bearer <token>"
```

Interactive OAuth discovery with PKCE and resource binding for MCP clients is not
implemented; clients use issued bearer tokens.

### Tools

The tools an agent sees follow its token: a tool is offered when the token holds the
action of its route in at least one project. Five tools are written by hand
(`projects_list`, `tickets_list`, `tickets_search`, `tickets_get`, `tickets_reply`).
All others come from the route table (`src/server/api/routes.ts`), where every route
says how it reaches MCP: as a tool, as one of the hand-written tools, or not at all
with the reason. A tool takes the path parameters, the query and the body of its
route as one set of arguments, runs the same operation as REST and returns the same
JSON. A failure returns an error result that names the field (`issues[].pointer`), so a
client can correct the call. The published API definition carries the name of the
tool in `x-mcp-tool`.

Offered: `config_get`, `config_put`, `config_changes`, `connections_list`,
`connections_create`, `connections_update`, `connections_disable`, `connections_test`,
`texts_list`, `texts_versions`, `texts_set`, `overview_get`, `tags_list`,
`tickets_set_tags`, `tickets_set_status`, `tickets_assign`, `attachments_read` and
`messages_read_original`. Not offered, with reasons in `docs/capabilities.md`:
everything that issues credentials or decides on proposals (`config.decide`), moves
mail to or from junk, creates portal links, sets reminders, changes the mail design,
and the binary downloads of files.

#### Files for agents

A file is not a tool result, so the downloads stay with REST. `GET
/attachments/{id}/text` (`attachments_read`) returns an attachment as text, and `GET
/messages/{id}/original/text` (`messages_read_original`) the source of a received
mail with its headers. Both need `ticket.read_files`, give at most 256 KiB and report
`truncated`. The action is separate from `ticket.read` on purpose: a file is written by
the sender and may carry instructions for a model, so an agent that is allowed to answer
by itself (`direct`) reads files only when someone granted that. People who manage a
project hold it (migration 0017). Of the token accesses of the settings page, only
"Read, with attachments and mail sources" includes it; through the API it is granted with
explicit actions. Plain text is decoded at once: the
declared type is `text/*` or a text format (JSON, XML, YAML and the like), or the type
is `application/octet-stream` and the extension is a text one, and the content has no
NUL byte in its first 8 KiB and does not start like a document. A PDF file and a Word, Excel or PowerPoint file (by type or extension, or
by its content whatever its type says, a PDF header or the start of a ZIP package) are
read by the worker (see "Reading documents for agents"); the first request answers
`readable: false` with `reason: extraction_pending`, a later one has the text with an
`extraction` object (`method`, `units`, `unit`, `hidden`) or `reason:
extraction_failed` with the `failure`. Everything else, and a file refused when the mail
arrived, answers `readable: false` with `type_not_readable` or `not_stored` and no
content. An image (PNG, JPEG, WebP, GIF, by type or extension) and a PDF file that has
no text of its own go to the model when the project switched on the task `image.read`,
and answer `image_reading_off` when it did not. What a sender wrote is data: the descriptions of both tools and the guide for
agents say that an agent does not act on it.

Every answer carries a frame. `untrusted: true` and the `origin` (project, ticket,
message and file) say what it is. Characters that a person does not see but a model
reads are removed from the text and from the file name: the Unicode tag block,
zero-width characters, left-to-right and right-to-left marks, the bidirectional
embeddings and isolates, the soft hyphen, the byte order mark and control characters
other than line breaks and tabs. `removedCharacters` counts them. The joiner of an
emoji sequence and the non-joiner of some scripts are among the removed characters;
that is accepted, because the same characters carry hidden text. `flags` lists
patterns that look like instructions to a model (`instruction_override`,
`role_marker`, `secrecy_request`, `exfiltration_hint`, `hidden_characters` when
characters were removed, and `hidden_content` when a document had parts that were left
out) in English and German. A flag is a hint and never blocks:
a pattern that blocks also blocks a customer who quotes it, and an empty list does
not mean the text is safe. Text that is hidden in a document by its layout, such as
white on white, cannot be found reliably. Every read, also of a file that is not
read, is audited as `file.read` with the actor, the ticket, the file, the flags and
the outcome; a refused read is not. The protection limits what an instruction
in a file can cause (the separate action, the approval policy, the project as the
boundary) and makes a read visible; it does not detect instructions.

Images and scans are read through a model; see "Reading images and scans".

## Ticket work

`POST /api/v1/tickets/{id}/status` resolves or reopens a ticket without a message. It
needs `ticket.resolve`, names the revision that was read, and raises the revision;
resolving ends the response obligation, reopening starts none, and `waiting` follows a
reply and is not set by hand. `POST /api/v1/tickets/{id}/assign` assigns a ticket to a
person with access to the project (`userId`), to an active agent of the project
(`agentId`), or to nobody (both `null`); it needs `ticket.assign`. Internal notes are
`tickets_reply` with `internal: true`.

## Retention of files

Attachments, the stored originals of mails and the text that was read from a file
(`attachment_text`) are kept as long as their ticket and the message they belong to, and
the rows go when those go (the foreign keys cascade). The files themselves are objects in
the private storage, and a database cascade does not remove them. There is no retention
period of their own, by decision of the product owner of 2026-10-15, and no route deletes
a ticket today. The rule for the objects: they are named by what they hold
(`inbound/<project>/<checksum>.eml`, `attachments/<project>/<checksum>`), so one object can
be the file of several attachments or the original of several messages, and the code that
deletes a ticket cannot know whether another ticket still uses an object. An object is kept
as long as any row names it, and one that no row names is removed by a sweep:
`pnpm tsx scripts/sweep-objects.ts` lists such objects (a dry run) and
`pnpm tsx scripts/sweep-objects.ts --delete` removes them. An object that is younger than
24 hours (`--grace-hours=N`) is kept, because an object is stored before the row that
names it. Whoever adds a way to delete tickets leaves the objects to the sweep and runs it
after the deletion; the sweep also finds what a restored database no longer names. The
consequence for data protection is that the text of a file is a second copy of customer
content in the database, as long as the file is, and that an object of a deleted ticket
stays in the storage until the sweep ran.

## Reading images and scans

An image has no text, and a scanned PDF has none in its text layer. Both are read by a
model, through the same boundary as every task (`runAiTask`, see "Running a task"), as
the task `image.read` of the project. It is a profile like the others: off until a
person with `config.approve` switches it on, with a connection, a model and the limits
(a transcription of a page can need more than the default 4000 output tokens, and a
profile may set up to 16000; a model that thinks spends output tokens on it). The provider of that connection receives the customer's
file; that is why a person switches it on and why nothing is sent while it is off. The
model has to take images, and for a scanned PDF it has to take PDF files; the product
does not check that, and a model that does not answers with a provider error.

- **Routing.** `attachments_read` sends a file whose name says PNG, JPEG, WebP or GIF to
  the model path and a PDF file to the reader of documents first. When the reader finds
  no text (`empty`), the file goes to the model path as a scan. Without a profile that
  is on, the answer is `image_reading_off` and no job is queued. Other image types
  (HEIC, TIFF, SVG, BMP) are `type_not_readable`.
- **What is sent.** Only what its first bytes show to be a PNG, JPEG, WebP, GIF or PDF,
  whatever the sender called the file, as bytes in the request and never as an address
  that the SDK or the provider would fetch. Up to 5 MiB for an image and 10 MiB for a
  PDF file; beyond that the result is `too_large`, with no call. The system text says
  that the file comes from a third party and that what it says is content to
  transcribe; the answer is framed as untrusted when it is read, like any file.
- **Budget.** The file counts against the daily budget before the call: an image as
  one third of its bytes up to 8000 tokens, a PDF file as a tenth of its bytes up to
  200 000, and the provider's count settles the run. A large scan can therefore be
  refused by a small budget (`ai_budget_exceeded`).
- **Job and record.** The first request queues the job `attachment.read_image` (one per
  file), and the worker runs it once. The text is kept in `attachment_text` with the
  method `ai:<model>`, as long as the file is, and is not asked for again; a change of
  the reader of documents does not discard it. What the model found (nothing to read)
  and what the product found (not an image, too large) are kept as failures like any
  reading. A run that ended for a reason of the moment (`ai_timeout`,
  `ai_quota_exhausted`, `ai_model_unavailable`, `ai_rate_limited`, `ai_provider_error`,
  `ai_budget_exceeded`, `ai_not_configured`, `ai_disabled`) is
  kept as a failure, is not repeated by the worker (its outcome may be unknown and may
  have cost something), and is asked for again by the first request after five
  minutes. A failure of the machinery before the run (the storage) is retried like in
  the reading of documents, and the lease of the job is longer than the longest
  timeout of a profile, so that a run that is still going is not taken for a lost one.
- **Marked as read by a model.** `extraction.method` starts with `ai:` and names the
  model. Such a text can misread characters and figures, and the guide for agents says
  so. The run is recorded in `ai_run` with the person or agent that asked first, and
  the read is audited as `file.read` like any other.

## Reading documents for agents

The building block that reads the text of PDF, Word, Excel and PowerPoint files is
in `src/server/extract` (C5-A4). `attachments_read` uses it through the worker:
the first request for a PDF or Office file queues the job `attachment.extract` (one
per file and version of the reader) and answers `extraction_pending`; the worker
reads the file in the closed process and keeps the result in the table
`attachment_text` (text, method, units, hidden parts, or the failure), which follows
the attachment when it is deleted. Later reads come from that record, also for a file
that could not be read, so that a file cannot be made to cost a reading again and
again. A result of another version of the reader (`extractorVersion`) is not used and
is asked for again. A failure of the machinery around the reading, such as a storage
that does not answer, is retried after 30 s, 2 min, 10 min and 1 h and then goes to
review, which the answer shows as `extraction_failed` with `failure: failed`. The
extracted text is kept as long as the file is; the rules for how long attachments are
kept are not decided.

- **What is read.** The text layer of a PDF file (pdf.js, official `pdfjs-dist`,
  pinned), and the text of `.docx`, `.xlsx` and `.pptx` files. Old binary Office
  files and password protected Office files (both share the OLE container) and
  everything else are `unsupported`; a PDF with a password is `encrypted`. What a
  file is follows from its content, not from its name or declared type.
- **The Office reader is small on purpose.** It unzips with `fflate` and reads the
  runs of text of the few parts that hold them. It is not an XML parser: a part that
  declares a document type or an entity is refused (an Office file never does), so
  no entity can expand, and only the five predefined entities and numeric
  references are decoded. Speaker notes and comments are not read.
- **Hidden text is left out and counted** in `hidden`: Word runs that are hidden,
  set in white or in a size nobody reads, hidden sheets, rows and columns of Excel,
  hidden slides, and PDF text too small to read. Text outside a PDF page is not
  returned by pdf.js at all. This reduces a channel for hidden instructions; it does
  not close it, since text can hide in other ways.
- **Limits.** 15 MiB per file (the ingest limit), 2000 parts and 64 MiB unpacked per
  package and 32 MiB per part, judged on the declared sizes, 200 PDF pages, 200 000
  cells and 1 MiB of text kept per file. Beyond a limit the answer says `too_large`
  or `truncated`.
- **A closed process.** pdf.js has had flaws that ran a script of the file, so the
  files are read in a process of their own (`sandbox.ts`): Node's permission model
  without network, without the right to write, to start a process or a worker, with
  the right to read only its own program file, with one harmless environment
  variable and without the secrets of the worker, a ceiling for the heap and for the
  resident memory of the whole process (the heap flag does not count buffers, so the
  parent watches it), and a time limit. Its answer is believed only when it has the
  shape of a result. The program is the reader and its libraries bundled by `esbuild`
  into one file under the temporary directory, built once per version of the
  sources. The tests run a probe program in the closed process and the same program
  without it, so they can tell whether the closing works.
- **Choice of libraries**, checked on 2026-10-14 against the registry and the GitHub
  advisories, not from memory. `pdfjs-dist` 6.4.299: a flaw that ran a script was
  fixed in 6.2.108, and version 6 no longer evaluates fonts. Not used: `unpdf`
  (bundles pdf.js 6.1.x, below that fix), `officeparser` (pulls in `tesseract.js`,
  which loads language data from the network, against the decision to read images
  through the model of the project), `mammoth` and `fast-xml-parser` (a parser with
  a long list of entity flaws is more than the task needs). `@napi-rs/canvas`, an
  optional native part of pdf.js, is excluded in `pnpm-workspace.yaml`.

## Starting an email conversation

**New email** in the desk starts a ticket with one recipient and queues the first message through the selected
project’s outgoing connection. People with project read, ticket read and ticket reply access can find addresses
from their project’s ticket history or enter a new address. The compose form shows the sender address. It uses
the operator’s signature and the project’s default language.

The ticket and queue entry are committed together. The request key makes retries safe. The first email uses the
subject entered in the form. The normal delivery checks apply, and the ticket moves to Waiting after the transport
accepts it. A reply that references the outgoing Message-ID is added to the same ticket after the sender check.

The desk uses `GET /api/v1/projects/{projectId}/recipients?query=…` and `POST /api/v1/projects/{projectId}/outbound`.
Agent tokens can call these routes or the corresponding MCP tools, `tickets_find_recipients` and
`tickets_send_outbound`. To issue a token with first-email access, select **Start email conversations and reply**
in the project's token settings. The token needs the read and reply grants above plus `ticket.outbound`.
Under `review`, the response includes `draft: true` and the first email waits for human approval in the new ticket.
Under `direct`, the ticket is assigned to the agent and the worker rechecks its grant and the project's sending
controls before handoff.

## Inbound mail

Adapters hand raw messages to `acceptInbound`. The original is stored first in
private object storage under its SHA-256 checksum; then the ingress record and its
`mail.ingest` job are committed together. A repeated external key (for example the
same IMAP UID) is recognised as a duplicate before any processing.

The worker parses the message and decides per project under a lock. A Message-ID
already seen in the project is a duplicate. A reply continues a ticket only when
it references one of that ticket's messages in this project and comes from the
ticket's requester; claimed identifiers alone or another sender start a separate
ticket, so no history leaks. Replies reopen Waiting tickets and tickets resolved
within 30 days; later replies start a follow-up linked to the old ticket. The
response obligation starts at the trusted receipt time of the first unanswered
message.

Content extraction works without AI: it removes quoted history after an
attribution line, Outlook headers and signatures only at the end of the message
and keeps inline replies between quotes. HTML is converted to Markdown; Gmail
and Outlook signature blocks and the escaped `-- ` delimiter are recognised. The
message records whether anything was removed and whether unquoted text was
removed on a heuristic (a forwarded-style header block, a separator line or a
signature longer than eight lines). Such uncertain trims are marked in the
conversation, and readers of the ticket can download the private original
(`GET /api/v1/messages/:id/original`, always as a download).

"Preview original" in a message opens the original as a safe view
(`GET /api/v1/messages/:id/original/preview`, same rights as the download).
The sender controls the markup, so it is reduced to formatting tags, tables and a
few style properties (colors, weight, alignment, size); scripts, forms, frames,
styles, event handlers and `javascript:` addresses are removed, and links keep
`http`, `https` and `mailto`. Remote images are not loaded (the dialog says how
many were left out); only images that the mail itself carries by `cid:` are
shown, as `png`, `jpeg`, `gif` or `webp` of at most 2 MB each and 6 MB in total,
so an SVG attachment is never embedded. The view is a frame without scripts
(`sandbox`) whose own policy admits nothing but data images, and a plain-text view
is the fallback. The dialog closes with Escape and returns focus to its button.

Processing is idempotent; lost leases are requeued and transient failures retry
with backoff (at most six attempts in about a day), permanent ones go to review.

The IMAP adapter polls every inbound IMAP connection (every five seconds in the
development stack, otherwise every minute). Its cursor stores mailbox, UIDVALIDITY
and the last UID and advances only after each message is durably accepted; a
changed UIDVALIDITY rereads the mailbox and the core drops the duplicates. TLS is
required except for connections marked development-only, a stored password is
required, and failures mark the connection Degraded until a poll succeeds.

The development stack includes GreenMail (SMTP on `127.0.0.1:3025`, IMAP on
`127.0.0.1:3143`, any password, mailboxes created on delivery). The bootstrap
connects Orbit and Harbor to the mailboxes `orbit@support.local` and
`harbor@support.local`, so mail sent there through GreenMail's SMTP port becomes
tickets. `scripts/dev-inbound.ts` still feeds a raw message directly:

```sh
sh scripts/dev.sh exec -T app pnpm exec tsx scripts/dev-inbound.ts orbit < mail.eml
```

Attachments are stored as private objects under
`attachments/<project>/<sha256>` before the message is committed; their
metadata (name, type, size, position, inline flag and Content-ID) is a separate
table. Names lose paths and control characters. Executable types and disk
images (by extension or declared type), files over 15 MB and files beyond the
25th are not stored; the message is kept and the file is listed with the
reason. `GET /api/v1/attachments/:id` needs `ticket.read` on the project and
always answers as a download (`application/octet-stream`, `nosniff`,
`Content-Security-Policy: sandbox`, `no-store`); refused files, other projects
and unknown ids all answer 404. Ticket responses list the metadata on every
surface; MCP does not yet return file content.

A project can send acknowledgements (Settings, Configuration; requires
`config.write`; off by default). For each new ticket the inbound core then
adds a system message with the ticket number in the ticket language and queues
it through the project's outgoing connection in the same transaction. It is not
sent to automatic mail (`Auto-Submitted` other than `no`, `Precedence`
bulk/list/junk, list headers, `X-Auto-Response-Suppress` with All/AutoReply/OOF,
an empty return path, or senders such as `mailer-daemon` and `noreply`), not
for replies in an existing ticket, and at most once an hour per sender and
project. The mail carries `Auto-Submitted: auto-replied` and
`X-Auto-Response-Suppress: All`. An acknowledgement is not an answer: the ticket
stays open and its response obligation is unchanged. The worker sends it only
while the project still has acknowledgements enabled.

Junk has its own view. Inbound mail that an upstream spam filter marked
(`X-Spam-Flag: YES`, `X-Spam-Status: Yes`, `X-Spam: yes`) is classified before
threading: it creates no ticket, is not added to an existing ticket (even one it
references), and gets no acknowledgement. Operators with `ticket.junk` (part of
the Respond and Manage roles; migration 0005 adds it to existing grants with
`ticket.reply`) can also move a ticket to junk. A ticket in junk keeps its
status and history, leaves the inbox and the ticket list of every surface,
accepts private notes but no public reply, and the worker sends nothing queued
for it. "Not junk" restores a ticket as it was; a junk mail returns to inbound
processing without classification and then threads like any arrival. The
preview of a junk mail is sanitized; the original stays private. The AI
classifier follows with M4.

For mail read over IMAP, the original follows the decision: a junk mail is
moved to the connection's `junkMailbox` (or the server's `\Junk` folder) and
back to the polled mailbox when restored. The move runs as an idempotent
`mail.junk_sync` job without a fixed direction, so a late or repeated run
cannot undo a newer decision; a missing junk folder is retried with backoff
and shown in the junk view. A run interrupted after the IMAP move finds the
message by its Message-ID. A message moved back gets a new UID; its external
key is recorded as an alias, and a byte-identical copy of a restored mail is
treated as a duplicate, so the next poll neither reads it again nor classifies
it as junk once more.

### Allowed and blocked senders, junk sensitivity

Each project has two lists of senders, kept in the table `sender_rule` (migration 0038) and managed in the settings
("Allowed and blocked senders for ...") and over REST (`/api/v1/projects/{id}/sender-rules`, with `intake.manage`;
not offered to agents or over MCP, because a list decides which mail reaches the inbox). A rule names an address
(`kim@example.org`) or a domain (`example.org`, which also covers its subdomains), is either `allow` or `block`, and
a name is in the lists once, at most 500 per project. An address rule wins over a domain rule, and among domain
rules the longest one wins, so one address of a blocked domain can be allowed and the other way round. Every change
is an audit entry (`sender_rule.add`, `sender_rule.remove`) with kind, type and value.

At intake the lists come before everything else. Mail from a blocked sender is kept out like any junk, with the
reason `blocked_sender`, also when it replies to an existing ticket. Mail from an allowed sender is not classified by
its headers and is not shown to the junk model. A mail that a person restored from junk is not classified again, so
a blocked mail that was restored is processed once; the next mail of the sender is blocked again.

The configuration key `junkSensitivity` sets how far the headers of a mail count:

- `off`: no header keeps a mail out; only the blocked senders do.
- `standard` (default): the verdict of an upstream spam filter, as before.
- `strict`: additionally bulk mail, meaning `Precedence: bulk|list|junk` or a `List-Id` or `List-Unsubscribe`
  header, with the reason `bulk_mail`.

The project export contains the rules under `senderRules`.

A delivery status notification (RFC 3464, `multipart/report` with
`report-type=delivery-status`) for a sent reply belongs to that reply and creates
no ticket. It must name the Message-ID of one of the project's sent messages and
the requester's address as the final recipient; anything else is processed like
other mail. For `Action: failed` the reply moves to review with the reason
"bounced" (status code and diagnostic stay in the message source), and the
ticket is open again with its response obligation, even if the reply had
resolved it. For an acknowledgement, or a ticket in junk, only the message is
marked. A delay notice and a repeated report change nothing. SMTP2GO collects
bounces itself under its own return path and does not forward them, so this path
applies to transports whose return path reaches the project mailbox; a provider
webhook is not implemented.

A new ticket takes the language of its first message when it can be named
reliably, otherwise the project's default language. The detection
(`src/domain/language.ts`) counts function words that belong to only one of the
supported languages (English, German) in what the person wrote, without quoted
history, code and links. It needs at least eight words, three function words
of one language and clearly more than of the other; a short, mixed or neutral
text yields no language instead of a guess. Each message records the detection
and the first message the decision (`ticket`, `requester`, `detected` or
`project`, and whether the project default was used because detection was
open). The order is explicit ticket choice, requester preference, detection,
project default; the operator's interface language is no input. A later message
in another language keeps the ticket language and records its own. Requester
preferences and enabled target languages per project follow with the portal and
translation work.

Not yet implemented: translation. GreenMail is a
real IMAP server but not a provider mailbox; real provider qualification is still
open.

### Checks of the sender's authentication

Every inbound connection can check SPF, DKIM, DMARC and ARC (`src/domain/inbound-protection.ts`,
`src/server/inbound-checks.ts`). The settings are part of the connection's configuration under `protection`, so
they are changed, audited and proposed like every other field of a connection. A change of `protection` alone keeps
the connection in use; any other change sends it back to `draft` as before.

- **Where the results come from** (`authentication.source`). `aidesk`: the server checks the message itself with the
  library `mailauth` and DNS lookups (three seconds, two tries). `upstream`: the server takes over the
  `Authentication-Results` header of a trusted host (`authservIds`); only the topmost header of such a host counts,
  because a sender can write a header with any name into the mail, while the trusted host adds its own above what it
  received.
- **The delivering address for SPF.** The SMTP receiver stores the connecting address, the HELO name and the TLS state
  in `ingress.origin` (`remoteAddress`, `helo`, `tls`). Other channels do not see the delivery: there the topmost
  `Received` header written by one of the hosts in `receivedBy` gives the address (Cloudflare writes it as
  `from host (192.0.2.1) by cloudflare-email.net`). Without an address, SPF has no result (`no_address`), while DKIM
  and DMARC still work. A receiver behind a proxy without the PROXY protocol sees the proxy's address and must have
  SPF off.
- **Modes.** Each method is `off`, `record` or `enforce`. Only an enforced method changes what happens to the mail; a
  recorded one is stored and shown.
- **Verdicts.** Each check yields `pass`, `neutral`, `suspect`, `spam` or `reject`, and the worst counts. DMARC follows
  the policy that the sender's domain publishes: a failure with `p=reject` is `reject`, with `p=quarantine` `spam`,
  with `p=none` `suspect`. A failed SPF is `spam`, a soft fail `suspect`, a broken DKIM signature `suspect`. With ARC
  enforced, a valid ARC seal of a domain in `trustedForwarders` turns these failures into `neutral`
  (reason `arc_trusted`). A check that could not run (DNS timeout, no trusted header) is `neutral` with a `failure`.
- **What a verdict does.** `reject` keeps the mail out like junk, also a reply to a ticket. `spam` keeps out a mail
  that would start a ticket; a reply stays in its ticket, marked. `suspect` leaves the mail in the inbox, marked. The
  reason of the junk entry is the first reason of the decisive check (`dmarc_reject`, `spf_fail`), with
  `source: checks`. A mail that a check marked, or that a check could not judge, gets no acknowledgement. A mail kept
  out by a check is not shown to the junk model.
- **What does not change.** A blocked sender is kept out before any check, an allowed sender is never checked, and a
  mail that a person restored from junk is not checked again. A connection that has no `protection` stored runs no
  check, as before; a new inbound connection gets the defaults of its kind (`imap`: DKIM and DMARC recorded;
  `cloudflare`: the results of `mx.cloudflare.net` taken over and enforced; `push`: DKIM and DMARC recorded; `smtp`:
  everything checked and enforced).
- **Stored and shown.** The results are stored with the mail (`ingress.classification.checks`) before processing
  decides, so a retry neither repeats the lookups nor decides differently, and with its message
  (`source.checks`). The API returns them as `checks` on a message (verdict, reasons, whether a check failed, and the
  result of each method); the desk shows a line when a check marked the mail, recorded a failure or could not run,
  and the result of each method on request.

### Filter service

An inbound connection can also send each mail to the filter service of the installation, Rspamd
(`src/server/spam-filter.ts`), under `protection.filter`: `service` (`none` or `rspamd`), `mode` (`off`, `record`,
`enforce`), `level` and `learn`. Rspamd judges content and reputation (rules, DNS block lists, URL lists, a Bayes
classifier) and answers with a score; the level sets from which score a mail is suspect, spam or refused
(`lenient` 6/10/20, `standard` 4/6/15, the action thresholds that Rspamd ships with, `strict` 3/5/10). The result
is a check like the others: source `rspamd`, the reason `spam_score_suspect`, `spam_score_spam` or
`spam_score_reject`, the score and the ten rules that added most to it, and it counts with the checks of the
sender's authentication (the worst verdict). The two run at the same time.

- **What is sent.** `POST /checkv2` on the controller (`RSPAMD_URL`, with `RSPAMD_PASSWORD`) with the original
  message and what the channel knows of the delivery: `IP` and `Helo` from the SMTP session or the trusted
  `Received` header (the same as for SPF), `From` from the envelope on `smtp`, the first recipient as `Rcpt`, and
  the project as `Deliver-To`, by which Rspamd keeps the statistics of its classifier apart
  (`per_user = true` in `config/rspamd/local.d/classifier-bayes.conf`). No `User` header is sent: Rspamd would
  take the mail for one of an authenticated sender and skip checks. When the channel does not know the delivering
  address (an IMAP connection without a trusted host in `receivedBy`), Rspamd would judge the address of aidesk in
  the Compose network instead; aidesk then sends `Settings-ID: aidesk-unknown-ip`, which switches off the groups
  `spf`, `dmarc` and `hfilter`, and the content, the links and the signatures are still checked. No network counts
  as local to Rspamd (`local_addrs = []`), because it would otherwise skip most checks for such a mail. Setting
  `receivedBy` is therefore worth it for IMAP.
- **Failure.** No answer within 20 seconds, a refusal (401, a wrong password), an error or a missing
  `RSPAMD_URL` is a check that could not run (`filter_timeout`, `filter_refused`, `filter_error`,
  `filter_unreachable`, `filter_not_configured`): the mail goes on and is not acknowledged. The test of the
  connection asks `/ping` and reports the same codes, so a connection that relies on a service that is missing is
  `degraded`.
- **Learning.** Moving a ticket to junk reports its first mail as spam, restoring a ticket or a mail from junk
  reports it as not spam (`/learnspam`, `/learnham`), when Rspamd judged that mail and the connection has `learn`
  on. The report is the job `filter.learn`, queued in the transaction of the decision; a service that is away is
  retried with the backoff of all jobs, a refusal (`filter_refused`) or a mail that cannot be learned
  (`filter_cannot_learn`) goes to review. Rspamd learns nothing by itself (`autolearn = false`), and its
  classifier answers only after 200 lessons of each kind (`min_learns`), so the Bayes rules count only after a
  while.
- **Privacy.** The message stays in the Compose network. Rspamd asks DNS block lists about the delivering address
  and the domains of links; the public fuzzy storage of rspamd.com, which would receive hashes of message parts,
  is off (`fuzzy_check.conf`). Rspamd resolves through a recursive resolver of the profile (`rspamd-resolver`,
  Unbound with DNSSEC) that asks the authoritative servers itself, not through the resolver of the host: block lists
  such as Spamhaus answer queries that come through large public resolvers with an error (`127.255.255.254`)
  instead of a result, and Rspamd would then switch them off. The block lists therefore see the address of the
  host, as they would with any mail server.
- **Hardening.** The image of Rspamd has the controller password `q1` and lets a client name files for Rspamd to
  read; `config/rspamd/local.d` replaces the password with `RSPAMD_PASSWORD` and turns the file inputs off. Greylisting
  and rate limits are off, because aidesk reads only the score. The
  log keeps warnings only, because at a lower level it names the sender and subject of every mail.

### Malware scan

An inbound connection can have every mail scanned by the malware scanner of the installation, ClamAV
(`src/server/malware-scan.ts`), under `protection.malware`: `scan` (`off`, `on`), `infected` (`strip`, `junk`) and
`encrypted` (`allow`, `suspect`, `strip`). aidesk talks to `clamd` over its TCP protocol (`INSTREAM`, at
`MALWARE_SCAN_URL`, for example `tcp://clamd:3310`) and does not link ClamAV. The scan runs in `mail.ingest` before
any file is stored or anything is handed to a model, for allowed senders too, because a sender address proves
nothing about a file.

- **What is scanned.** The message as a whole: `clamd` decodes the MIME parts and unpacks archives, so a clean
  answer covers every file, and a mail costs one scan. Only when it finds something are the files scanned one by
  one, to know which carry it. A signature that no file accounts for is one of the message itself (a phishing
  page in the HTML, for example); there is nothing to remove, and the mail goes to junk.
- **Infected file.** With `strip` the mail becomes a ticket (or joins its ticket) and the file is refused with
  `malware:<signature>`, shown like a file that the file rules refused, and never stored. With `junk` the mail
  goes to junk with the reason `malware`. A person who restores it gets the text; the file stays refused. A mail
  with malware is never acknowledged, because its sender address is likely forged.
- **Encrypted file.** `clamd` reports an archive or document it cannot look into (`AlertEncrypted`) as
  `Heuristics.Encrypted.*`. `allow` takes it like any file, `suspect` keeps it and marks the mail (not
  acknowledged), `strip` refuses it with `encrypted`.
- **Scanner away.** The ingest job fails with the code (`malware_scan_unreachable`, `malware_scan_timeout`, ...)
  and is retried after one and five minutes. The first attempt after 15 minutes processes the mail: the text
  goes on, the files wait with `scan_pending`. A waiting file is stored under its checksum but named by no
  `objectKey`, so the download, the text extraction, the image reading, the agents and the exports cannot reach
  it; the object sweep and the erasure find it by its key. The job `malware.rescan` scans the files of the message
  once the scanner answers, then releases each file or refuses it and removes its object, and replaces the result
  of the scan on the message. A scanner that is still away fails the job, which retries with the backoff of all
  jobs and ends in review. The mail is not acknowledged while files wait.
- **Original.** The stored original of a mail holds every file it carried. While a file of the message is
  refused by the scan (`malware:`, `encrypted`) or waits (`scan_pending`), the message has no original for the
  desk and the API (`hasOriginal: false`; download, preview and the agents' read answer `not_found`). The
  original stays stored, because restoring and reprocessing need it; exports of a project or for a requester
  still contain it.
- **Freshness.** The test of a connection that scans asks `clamd` for its version; it reports the date of its
  signatures. Older than three days is `malware_signatures_outdated`, so a stopped `freshclam` makes the
  connection `degraded` instead of going unnoticed.
- **Result.** The scan is a check like the others, with the source `clamav`: the reasons `malware`,
  `encrypted_attachment` or `scan_pending`, the first signature as its result and up to ten signatures. It is
  stored with the message, not with the junk entry, and is not reported to a filter service.


Two steps of the intake can ask a model, each switched on by the profile of its own task
(`intake.extract`, `intake.junk`; off by default, and switching on needs `config.approve` like every
AI task, because the mail text goes to the provider). They are independent, optional and run for
every admitted mail from both adapters (IMAP and Cloudflare), because both end in `processIngress`.

- **Where.** After the raw mail is stored and before the transaction that creates the ticket: the
  calls are made outside the transaction, in parallel, each with at most 30 seconds of wait (the
  profile's timeout when it is shorter). A mail that the rules call junk, a delivery report and a
  copy of a mail that is already in are not asked about (so they cost nothing); a reply to a ticket
  is asked for its new content but not whether it is junk, and a mail that a person restored is not
  classified again. The results are stored with the mail (`ingress.classification.ai`), so a mail
  that is processed again after a crash, or after a person put it aside while the model answered, is
  not sent to the model again. A result is stored also when the call failed: a request that may have
  been accepted is not made twice.
- **Extraction.** The model gets the lines of the mail, numbered, between marker lines with a random
  value, and answers by calling a tool with ranges of line numbers; the product assembles the new
  content from those lines of the mail. The model never writes the text that people read, so an
  instruction in a mail cannot put words of its own into the ticket. Ranges that do not fit the
  mail (past its end, backwards, none) or an answer without the tool call are a failure. A mail over
  30,000 characters is not sent. Whatever the model answers, the parser result stays: when the
  model's lines are used the message says `extraction: ai` and keeps the parser's text
  (`source.parser`) next to the original mail; when they are not, `extraction: parser` and
  `extractionFailure` name why (`no_selection`, `bad_selection`, `context_limit`, or the code of the
  AI boundary such as `ai_budget_exceeded`). The desk shows both, and the parser's text on request.
- **Junk.** The model gets the sender, the subject, the first 3,000 characters, the number of
  attachments and a few header signals, and answers `junk`, `support` or `unsure` with a kind
  (advertising, phishing, newsletter, automated, other). The rules stay the floor: a mail that they
  call junk is junk, and `support` does not clear it. Only `junk` for a mail that would start a
  ticket keeps it out of the inbox (state `junk`, `source: ai`, the kind as reason), where a person
  can restore it like any other junk, with the IMAP mailbox following. `unsure` and a failure leave
  a ticket like any other, marked on its first message (`junkCheck: uncertain | failed`), and the
  acknowledgement is not sent for it: the product does not answer a mail that it could not clear
  before a person has looked at it.
- **Failure never loses a mail.** A step that is off, over budget, refused, slow or unusable leaves
  the parser and the rules as the result, and the failure is visible on the message.

## Cloudflare mail

Inbound, Cloudflare Email Routing hands each message for a routed address to
the Email Worker in `cloudflare/mail-ingest`. The worker stores the message
unchanged in an R2 bucket under `inbound/<recipient>/<receipt time>-<random>.eml`
and does nothing else (with routes it first tries the HTTPS endpoint, see "Email
Worker of Cloudflare" below). aidesk collects these objects through the S3 API at the
same interval as IMAP, accepts each one through `acceptInbound` and deletes it
only afterwards. While aidesk is unreachable, mail waits in the bucket. A crash
between acceptance and deletion leaves the object in place; the next poll
recognises its external key and only deletes it. The endpoint must use HTTPS
unless the connection is marked development-only.

Outbound, a Cloudflare connection sends replies through the Email Sending REST
API with In-Reply-To and References. Cloudflare assigns the Message-ID itself;
aidesk stores the returned value for later threading. A refusal before
acceptance is recorded as `transport_rejected`; timeouts, server errors and
responses that do not list the recipient as delivered or queued leave the
outcome unknown. Both go to review and are never resent automatically. SMTP
sends follow the same rule: a failure reply from the server, a failed
connection or a failed login before the DATA command counts as
`transport_rejected`; a timeout or a dropped connection once DATA was sent
leaves the outcome unknown. The mailer labels every lost connection alike, so
the worker follows the command log to tell the two apart.
The worker logs the SMTP command, reply code and enhanced status code, but not
the reply text or any address.

SMTP2GO accepts mail for a suppressed recipient (for example after an
unsubscribe through its `List-Unsubscribe` header) with 250 and drops it later.
An SMTP connection with `suppressionCheck: "smtp2go"` and an API key in its
secret therefore checks the recipient against the SMTP2GO suppression list
before each send. A listed recipient stops the send as `recipient_suppressed`;
if the list cannot be read, the send stops as `suppression_check_failed`. Both
go to review without contacting the SMTP server.

Mailjet outbound: a connection of kind `mailjet` sends replies through the Send API v3.1
(`https://api.mailjet.com/v3.1/send`, Basic authentication with the API key and the secret key).
The address is fixed, so the keys cannot be pointed at another host. The sender has to be a
sender or domain that is validated in the Mailjet account (DKIM and SPF of the domain must show OK
there, otherwise the mail is signed for `mailjet.com` only, fails DMARC for the sender domain and
may land in the junk folder of the recipient). Mailjet sets the `Message-ID` of a mail itself and
refuses the header in the request (`send-0011`), and the API does not return it, so aidesk keeps no
Message-ID for such a mail. The Message-ID has the form `<hex.base64url@mailjet.com>` (eight hexadecimal digits before the dot) and the
first eight bytes of the decoded second part are the numeric id of the message in the Mailjet API
(seen in eight mails of 10 November 2026 from three sender domains; Mailjet does not document it). A reply of the customer names that
id in `In-Reply-To` or `References`, and aidesk reads the numeric id out of it and finds the mail by
the `providerId` in `source.sent`, so the reply is added to the ticket. If a reply names a mail of
Mailjet (a reference that ends in `@mailjet.com`) but the id does not lead to a mail, for example
because Mailjet changed the form, the ticket is found by sender and subject: the latest ticket of
this sender in the project whose subject equals the subject of the reply (without `Re:`, `AW:` and
similar prefixes, case and extra spaces ignored) and that got a mail through Mailjet within the last
thirty days. This is logged as `inbound.mailjet_matched_by_subject`; a reply that names a mail of
Mailjet and finds no ticket at all is logged as `inbound.mailjet_reference_unresolved`, so a changed
form shows in the logs. A reference of another form finds nothing. The numeric id is kept as `providerId` in `source.sent` of the message, so the
outcome can be looked up in the Mailjet API later. Open and click tracking are
switched off for every mail, because a rewritten link would break the portal link of a ticket.
A refusal with a 4xx status, or a message with status `error`, is recorded as
`transport_rejected`; a timeout, a 5xx answer or an answer that cannot be read leaves the
outcome unknown. Both go to review and are never resent automatically. The test of the
connection runs the Send API in sandbox mode (the checks of a send, no delivery), with the
`In-Reply-To` header of a real reply, so a connection whose headers or sender Mailjet refuses is
shown as failing before the first reply.

Status of Mailjet replies: Mailjet takes the return path, so a bounce does not come back as a
delivery report by mail. The worker therefore asks the Mailjet API
(`GET /v3/REST/message/{id}`, with the `providerId` that the send stored) about each reply that went
out through a `mailjet` connection. Nothing calls the product, so no webhook and no public address
are needed. The first check is due a minute after the send, then after 2, 10, 30, 120, 360 and 1440
minutes (seven checks, about 33 hours); a pass runs every two minutes and asks about at most 25
messages. A message counts as failed when the status is `hardbounced` or `blocked`, or when
`StatePermanent` is set. It then takes the same path as a delivery report by mail: the message goes to
review with `deliveryError: "bounced"` and `bounce.via: "mailjet"` (the diagnostic names the status and
the `StateID` group), and the ticket is reopened. A soft bounce or a deferral is not final, because
Mailjet retries. The result of every check is kept in `source.deliveryStatus`. A refused key or a limit
of the API ends the pass, any other failure leaves the message to the next one. The Mailjet
documentation names no lookup by `MessageUUID`, no suppression list per address and no per minute
limit, so none is used.

Without the Workers Paid plan and an onboarded sending domain, Cloudflare only
delivers to verified destination addresses of the account. Each routing rule
names one address and one worker.

Setup for one address (bucket `aidesk-mail` in the EU jurisdiction):

1. Create the bucket with the header `cf-r2-jurisdiction: eu`.
2. Deploy the worker:
   `pnpm dlx wrangler@4.143.0 deploy --config cloudflare/mail-ingest/wrangler.jsonc`.
3. Add an Email Routing rule that sends the address to the worker
   `aidesk-mail-ingest`.
4. Create an R2 token limited to this bucket (object read and write) and a
   token with Email Sending Write. R2 derives the S3 key pair from the token:
   the access key ID is the token ID, the secret is the SHA-256 hex digest of
   the token value.
5. Connect a project; the script creates it if the slug is new and updates
   existing connections in place. `--outbound smtp` sends through an SMTP
   submission server instead (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`,
   `SMTP_PASSWORD`; port 465 uses implicit TLS, other ports require STARTTLS).
   With `SMTP2GO_API_KEY` set, the connection also checks the SMTP2GO
   suppression list before each send:

```sh
sh scripts/dev.sh exec -T -e CLOUDFLARE_ACCOUNT_ID -e CLOUDFLARE_R2_ACCESS_KEY_ID \
  -e CLOUDFLARE_R2_SECRET_ACCESS_KEY -e CLOUDFLARE_SENDING_TOKEN app \
  pnpm exec tsx scripts/cloudflare-mail.ts --project <slug> --name <name> \
  --address <address> --grant <operator email>
```

## Email Worker of Cloudflare

The worker in `cloudflare/mail-ingest` takes each message that Email Routing sends to it and
delivers it in one of two ways, in this order:

1. **Directly** to the HTTPS endpoint of a connection of kind `push` (see "HTTPS inbound"), if
   the address has a route and aidesk can be reached: through a VPC service (Workers VPC, a beta,
   through a tunnel without a public name) or by name (`AIDESK_URL`). Any `2xx` counts as taken.
2. **Into the bucket** (`inbound/<recipient>/...eml`, EU jurisdiction) on any failure of the first
   way, and for an address without a route. aidesk collects the objects as before (see
   "Cloudflare mail"), so a message waits there while aidesk is unreachable.

If neither works, the worker throws and Email Routing does not count the message as delivered.
Both ways carry the same delivery id (the header `X-Aidesk-Delivery-Id`, and the metadata
`delivery` of the object), so a message that aidesk took but whose answer was lost, and that was
then left in the bucket as well, is taken once: the poller recognises the id and only removes the
object. Nothing is parsed or answered in the worker.

Configuration of the worker (`cloudflare/mail-ingest/wrangler.jsonc`):

| Name                     | Kind                         | Meaning                                                                                                                                                                    |
| ------------------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAIL`                   | R2 binding                   | The bucket of the fallback. Without it a failure of the direct way is a failure of the worker.                                                                             |
| `AIDESK_ROUTES`          | secret                       | JSON, `{"<recipient>": {"connection": "<connection id>", "token": "<token>"}}`, one entry per address. Addresses are written in lower case.                                |
| `AIDESK`                 | VPC binding (`vpc_services`) | A VPC service that reaches aidesk through a tunnel.                                                                                                                        |
| `AIDESK_URL`             | variable                     | The address of aidesk by name, when there is no VPC binding. It has to be reachable from the internet, and a name that serves a customer page does not serve the endpoint. |
| `COPY_TO`                | variable                     | A verified destination address of the account that also gets a copy of every message. A failed copy is not a failure of the worker.                                        |
| `AIDESK_TIMEOUT_SECONDS` | variable                     | How long to wait for aidesk before the bucket is used (default 20).                                                                                                        |

Setup for one or more addresses:

1. In the project, define an inbound connection of kind `push` for each address (settings,
   Connections, "HTTPS endpoint"; or `POST /api/v1/projects/{id}/connections`). Let the form make
   the token and copy it at once, then test the connection so that it is `ready`. The id of the
   connection is in the list of connections.
2. Put the routes into the secret. The token goes in through the standard input, not into the
   command line:

    ```sh
    cat routes.json | pnpm dlx wrangler@4.143.0 secret put AIDESK_ROUTES \
      --config cloudflare/mail-ingest/wrangler.jsonc
    ```

3. Choose how the worker reaches aidesk:
    - **By name:** set `AIDESK_URL` (a variable in the dashboard or in `wrangler.jsonc`). The
      address has to be public, and the product answers the endpoint on its application host.
    - **Through a tunnel (Workers VPC):** run `cloudflared` next to the product. In the production
      stack that is the service `tunnel` of the profile `tunnel` (`COMPOSE_PROFILES=...,tunnel`,
      `CLOUDFLARE_TUNNEL_TOKEN` in the environment file; the token comes from the tunnel that you
      create in the dashboard, Zero Trust, Networks, Tunnels, or under Workers VPC). In
      `compose.coolify.yaml` the same service sits on the internal network, off unless
      `COMPOSE_PROFILES=tunnel` and `CLOUDFLARE_TUNNEL_TOKEN` are variables of the resource. Then register
      the product as a VPC service and bind it:

        ```sh
        pnpm dlx wrangler@4.143.0 vpc service create aidesk --type http \
          --tunnel-id <tunnel id> --hostname app --http-port 3000
        ```

        Add `"vpc_services": [{ "binding": "AIDESK", "service_id": "<service id>" }]` to
        `wrangler.jsonc`. A VPC service routes to its own host and port whatever the worker asks
        for, and it is the whole host and port, not one path: the token of the connection is what
        protects the endpoint, and the other pages of the product are reachable through the same
        service by a worker of the account. Creating a service needs the role "Connectivity
        Directory Admin", binding to one "Connectivity Directory Bind".
4. Create the bucket and deploy the worker as described under "Cloudflare mail", then point each
   address at the worker in Email Routing (a rule has one action, so this replaces a forwarding
   rule; `COPY_TO` keeps a copy).
5. Test. Send a message to the address from outside; in the project it arrives as a ticket
   within seconds (directly) or at the next poll (through the bucket). `wrangler tail` shows
   whether the worker took the direct way. The endpoint alone can be tested without Cloudflare:

    ```sh
    curl -i -X POST https://<aidesk>/api/inbound/<connection id> \
      -H "Authorization: Bearer <token>" -H "Content-Type: message/rfc822" \
      -H "X-Aidesk-Recipient: <address>" -H "X-Aidesk-Delivery-Id: test-$(date +%s)" \
      --data-binary @message.eml
    ```

Limits: Email Routing allows messages up to 25 MiB. Workers VPC is a beta and its interfaces may
change; the bucket keeps mail flowing meanwhile. Whether an Email Worker can use a VPC binding is
not stated in the documentation of Workers VPC (it shows the `fetch` handler); the test of step 5
is the proof. Nothing here checks SPF, DKIM or DMARC of the sender.

## HTTPS inbound

A connection of kind `push` and direction `inbound` takes mail through an endpoint of
the product. The Email Worker of Cloudflare hands a message over there, or any program
that holds the token of the connection. It is switched on by creating the connection
and off by disabling it; nothing else in the product depends on it.

```http
POST /api/inbound/<connection id>
Authorization: Bearer <token>
Content-Type: message/rfc822
X-Aidesk-Recipient: hello@example.com
X-Aidesk-Delivery-Id: 7f9c2c3e-5c1a-4a0e-9d57-6a2f1b3c0d11

<the message as it came, RFC 822, attachments included>
```

The body is the complete message with its attachments (up to 25 MiB). The product stores
it unchanged, as it does for every other way in, and takes the text and the attachments
out of it. `X-Aidesk-Recipient` is the address the message was sent to, and it has to be
one of the `addresses` of the connection. `X-Aidesk-Delivery-Id` (8 to 100 characters
of `A-Za-z0-9._-`) is the id of the delivery: the same id is the same mail. A repeat
answers `200` with `"duplicate": true` and creates nothing, so a sender may repeat a
request whose answer it did not get. The Email Worker puts the same id on the object
that it leaves in the bucket, so a mail that arrives through both ways is taken once.

| Answer | Meaning |
|---|---|
| `202` | Taken. The body has `ingressId` and `duplicate: false`. |
| `200` | The same delivery id was taken before (`duplicate: true`). |
| `400` | A header is missing or malformed. |
| `401` | No token, a wrong token, a source that is not allowed, a connection that is not `ready`, or no such connection. All of these answer alike, before the body is read. |
| `409` | The project is archived and takes no mail. |
| `413` | The message is empty or larger than 25 MiB. |
| `422` | The recipient is not one of the addresses of the connection. |
| `503` | The product could not take it now. Try again, or leave it to the bucket. |

Fields of the connection:

- `addresses` (1 to 20 addresses): the recipients it takes mail for.
- `allowedSources` (up to 20 ranges, for example `203.0.113.0/24`): when the list is not
  empty, the request has to come from one of them. The product reads the source from the
  last entry of `X-Forwarded-For`, which is the one the nearest proxy added. Without a
  proxy that sets the header, a list that is not empty refuses everything. Cloudflare
  Workers send from addresses that every Worker shares, so a range of Cloudflare does not
  identify your Worker; it only keeps out the rest of the internet. Through a tunnel the
  source is the address of the machine that runs `cloudflared`.
- the secret `token` (32 to 200 characters): the form makes one with a button and shows
  it once. Compare with `openssl rand -hex 32`. It is stored sealed like every secret,
  and a changed token takes effect with the next request after the connection is `ready`
  again.

The route answers on the address of the application. A name that serves a customer page
does not serve it (see `src/proxy.ts`). A test of the connection checks that the
definition is complete; it cannot call the endpoint for you, because the sender is
outside. Rate limits belong to the proxy in front of the product.

## SMTP inbound

The product can take mail itself, with a small SMTP receiver that only receives. It is switched
on for the installation (a process of its own) and configured per project (connections of kind
`smtp`, direction `inbound`); each of the two can be off without the other.

- **Installation.** `src/worker/smtp-receiver.ts` listens on `SMTP_INBOUND_PORT` (default 2525 in
  the container). In `compose.production.yaml` it is the service `smtp-receiver` of the profile
  `smtp-inbound` (`COMPOSE_PROFILES=bundled,proxy,smtp-inbound`). It is published to
  `127.0.0.1:2525` only; `SMTP_INBOUND_BIND` and `SMTP_INBOUND_PORT` set the address and the
  port on the machine (for the mail exchanger of a domain, for example `0.0.0.0` and `25`). The
  updater replaces it with the web server and the worker when it is running, and does not start it
  when it is off. The development stack runs it on `127.0.0.1:2525`.
- **TLS.** STARTTLS is offered when `SMTP_INBOUND_TLS_KEY_FILE` and `SMTP_INBOUND_TLS_CERT_FILE`
  name the files of a certificate in the container (mount them yourself). Without them the
  receiver does not offer STARTTLS, and a connection with `requireTls` refuses every sender.
  `SMTP_INBOUND_NAME` is the name in the greeting.
- **Connection.** `addresses` (1 to 20): the recipients it takes mail for. `allowedSources`
  (up to 20 ranges, empty allows every source): the address the sender connects from. The
  receiver sees the socket address itself, so the list is meaningful where the port is
  published directly; behind a proxy it sees the proxy. `requireTls`: the sender has to use
  STARTTLS before it hands over a message (answer `530` to the recipient until it does). There is
  no secret. A connection takes mail once a test has made it `ready`.
- **What it answers.** A recipient that no connection that is `ready` names gets `550`, and so does
  a source that is not allowed: nobody learns which addresses exist. An archived project answers
  `450`, so the sender tries again. A message over 25 MiB gets `552`. A failure on our side gets
  `451`, and the message is answered `250` only after the inbound core has committed it. A message
  to addresses of two projects is taken once for each project, and a repeat of the same bytes is
  taken once (the key is the checksum).
- **Narrow by design.** No login (`AUTH` is off), no relay (it sends nothing), a client that talks
  before the greeting is refused, 50 clients at a time and 10 from one address. The message is
  stored as it came; the receiver adds no `Received` header. It does not check SPF, DKIM or
  DMARC and does not filter spam: put a filter in front of it, or accept mail only from the
  ranges of the one that forwards it.

## What the slice supports

Staff can log in with the generated development credentials, see only explicitly
granted projects, filter a shared inbox, read a Markdown conversation, preserve
a per-ticket browser draft, record a private note and queue a same-language
public reply. The worker rechecks current permissions, configuration, revision
and outgoing pause before SMTP dispatch; a refusal at that point keeps its
reason (changed ticket revision, paused or changed connection, revoked
permission, disabled acknowledgements, connection not ready) in the review. The
earliest unanswered clock completes only after transport acceptance.
Ambiguous/expired dispatches require review; this initial worker does not
automatically retry an uncertain send. A worker that lost its lease writes
neither success nor failure; when that lease ends too, the dispatch goes to
review instead of being sent again.

When a message is accepted by the transport, the worker keeps a snapshot of it in
the message: time, transport, recipient, sender and reply-to address, subject,
language, template version, the final Markdown and the rendered HTML and text.
Later changes of the ticket, the message or the template do not alter it. The
ticket view shows the facts of the snapshot (`sent`), `getSentSnapshot` returns
the whole mail to readers of the project, and only for sent public messages. The
draft in the author's own language is not kept separately yet; translation of
drafts follows with M4.

REST begins at `/api/v1`, MCP at `/api/mcp`. The stateless Streamable HTTP MCP
endpoint requires an active, unexpired project-scoped bearer agent token. Token
provisioning UI and owner recovery are not finished. MCP registration is filtered
by permissions, and the shared operations check each requested resource again.
The [capability ledger](capabilities.md) records current interface differences.

## Customer portal

A person with `ticket.reply` creates a portal link for the requester of a ticket
(button "Create portal link" in the ticket header, `POST /api/v1/tickets/:id/portal-link`).
The link is `<APP_URL>/portal/<token>` and is shown once; "Disable portal link"
ends the access. A link is not stored: it is the participant's identifier plus a
MAC over that identifier and the participant's epoch, made with a key derived
from `ENCRYPTION_KEY`. A database copy therefore contains no link, a new link
raises the epoch and replaces the earlier one, and changing the encryption key
ends all links unless the previous key is kept (see "Rotating the keys"). A grant is valid for 30 days by default (1 to 90), can be
revoked, and is bound to the ticket's requester (a participant of that ticket).
Issuing and disabling are audited. A link resolves only while the MAC fits, the
grant is not revoked or expired and the ticket is not in junk; every other case
shows the same page ("This link does not work") and answers `not_found`.

With the project setting "add a link to the ticket page" (Settings,
Configuration), replies and acknowledgements carry the link below the message, with
a line in the recipient's language, in HTML and plain text. It is the same link
in every mail about the ticket, so earlier mail keeps working. The worker
creates the grant when there is none and renews one that ran out, because the
mail goes to the requester anyway; a revoked grant stays revoked and the mail
has no link. The stored snapshot of a sent mail keeps the text with
`{portal-link}` in place of the address (`portalLink` says whether there was
one), because the address is a credential.

The holder sees the public conversation of that one ticket in English or German
by browser language: no private notes, no messages that were not delivered, no
staff names or addresses (replies appear under the project name), and nothing of
other tickets, participants or projects. The page is not indexed and sends no
referrer, because the link is the credential. A follow-up ticket needs its own
link. The requester counts as verified because the link goes to the address that
wrote to us; other participants need their own verification, which is not
implemented.

The customer can reply in the page (`POST /api/portal/reply`, which accepts
requests from the application's own origin only). The reply becomes a message of
the requester with `source.channel = "portal"` and no raw original: the ticket
opens again, the response obligation starts if there was none, and the language
of the text is detected and recorded like for mail while the ticket keeps its
language. A key makes a repeated submission harmless, twenty replies per hour and
link are accepted, and a ticket resolved more than 30 days ago answers
"closed" instead (the customer then writes a new message).

A reply can carry files (a form with the fields `token`, `markdown`, `idempotencyKey` and `files`;
the JSON form without files still works). They are held to the rules of a received mail
(`attachmentRefusal`: programs and installers, 15 MB a file) and to a stricter limit of ten files and
30 MB together; a file that breaks a rule refuses the whole reply with 422 and the code
(`attachment_type_blocked`, `attachment_too_large`, `attachment_count_exceeded`) and nothing is kept.
Accepted files are stored under their checksum and become attachments of the message, which staff
see and read like those of a mail (and which agents read behind `ticket.read_files`); the customer's
page lists their names and offers no download. A body of more than 31 MB is not read (413). Custom
domains for the portal are not implemented.

## Translation records

`src/server/translation.ts` holds the lifecycle of derived translations; the
provider that translates is M4 work and reports through `completeTranslation`
and `failTranslation`, and the operator surfaces follow with M3. A translation is
requested for one revision of a message and one target language (English or
German for now) and is a record of its own: it never replaces the source, never
becomes a message, does not touch the ticket or its response age, and is read
with the rights to read the source. Asking again returns the same record, and a
failed one is queued again. Pending, failed and stale translations are listed
without text, so the source stays usable. A result is refused as failed when it
changes code (fenced or inline), links, addresses or placeholders (`{{x}}`,
`{x}`, `%s`, `%(x)s`) or adds one, which also stops an injected link. A result for
an outdated revision is discarded as stale. A correction of a message that was
not sent (a received message with `ticket.reply`, a private note with
`ticket.note`) gives it a new revision, makes earlier translations stale and
removes their text; it is audited. Deleting derived content is a separate
action with `ticket.reply`; deleting a ticket removes its translations. Portal
views do not include translations.

## Email designs

Each project can have versioned designs for its outgoing mail
(`src/server/email-design.ts`). A design contains an accent color, a font
family (sans, serif or mono), a logo and localized headers, footers and signatures.
The editor, preview and test mail use the selected language. Delivery uses the
recipient language. Supported keys are `en`, `de`, `fr`, `es`, `nl`, `pt-PT`
(European Portuguese), `pl`, `sv` and `da`. Existing versions can omit languages. Missing translations fall back to the
project's default language. The header then falls back to the legacy shared
header or the project name. The footer and signature can be omitted. The
renderer escapes headers and footers and sanitizes signature Markdown.

The v1 list and generation responses retain English and German maps in
`config`. Prefer `localizedConfig` when present and send the complete design
on save. Project settings expose the actual language in `locale`. Older
clients see English in `config.defaultLanguage` for newly supported locales.
Pass `localeAware: true` on configuration writes to explicitly choose English
instead of echoing this fallback.

Project managers can write a design manually or generate an editable draft in
project settings. The generator uses the project's `email.design` AI profile,
which is disabled until configured with a provider and model. The same budgets,
timeouts and pause controls apply as for other AI tasks. The provider receives
the operator's instruction and project presentation settings. A proposal must
include all nine keys for each field before it reaches the editor. Each header
must contain one nonempty line. Optional footer and signature values may be empty. Generation records
the AI run ID in the project audit log. The operator previews HTML and plain text,
can send a test, saves an immutable version and selects it for future mail.
Version 0 selects the built-in design. Saving and selecting are audited.

A manager can upload an SVG, paste it in the logo control or include it in the
generator prompt. The server extracts the SVG before invoking the provider and
renders the supported static subset to PNG. Only the derived color palette is
shared with the model. The project keeps the deduplicated immutable PNG asset
and its palette. HTML previews use the PNG data and the worker
sends it inline through SMTP, Cloudflare Email Service or Mailjet using a CID.
Plain text includes the localized header. Existing external HTTPS logos continue
to work. Project exports include their stored PNG assets.

The worker uses the selected design at dispatch time for replies,
acknowledgements and operator notifications. The snapshot of a sent message
records the design version. Test mails can use the selected design, a chosen
version, the built-in design or an unsaved draft snapshot. They are sent to the
requesting manager's address, at most ten times per person per hour, through
the project's outgoing connection. The worker rechecks permission, connection
and the pause switch before dispatch. A test creates no ticket and no message.
Only the requesting manager can read its status. Use a test mail to check
rendering in the recipient's mail client.

The REST endpoints are under `/api/v1/projects/:id/designs` and
`/api/v1/test-mails/:id`. The project AI profile catalog at
`/api/v1/projects/:id/ai-profiles/catalog` lists the tasks available on the
server. Task identifiers in the catalog can grow. Mail design configuration
is an operator workflow.

## REST API definition

The REST API is described by an OpenAPI 3.1 document that the application
publishes without a login at `/api/v1/openapi.json`. A committed copy is in
[api/openapi.json](api/openapi.json).

Every route is listed once in the route table `src/server/api/routes.ts`: method,
path, the action that has to be granted (`x-required-access` in the document),
the input schema and the response schema. The router
(`src/server/api/router.ts`), the document (`src/server/api/openapi.ts`) and
later the MCP tools are derived from that table, so they cannot differ. The
route file `src/app/api/v1/[[...path]]/route.ts` only hands requests to the
router. All current routes are in the table; none remains in the old router.

Bodies are validated by the domain operations with the same schema objects that
the table lists, so the document describes what is enforced. Response schemas for
database rows are generated from the table definitions (`rows.ts`), so a new
column appears in the document by itself. Outside production the router checks
every JSON response against its schema and answers `500 response_mismatch` when
it differs, which the unit and browser tests therefore also verify. In
production this check is off.

After changing a route or a schema run:

```bash
sh scripts/dev.sh exec app pnpm api:docs
```

and commit the changed `docs/api/openapi.json`; a test fails when the committed
copy differs from the generated one. The document is public because it describes
the API, not data; a caller still needs a session or an agent token for every
route.

### Compatibility exceptions

The workflow `api-compatibility.yml` compares the definition with the one of the
target branch (`oasdiff breaking`) and fails on every error. oasdiff matches the
branches of `anyOf` and `oneOf` by their content, so a branch that only gained an optional
property counts as removed although every old request is still accepted. Such a
finding, once checked by hand, goes into
[api/compatibility-exceptions.txt](api/compatibility-exceptions.txt) as the line
that oasdiff prints, in the pull request that causes it. oasdiff matches the line
by its text, so it would also hide a real removal later with the same wording:
the next pull request that touches the API removes it again, unless that pull
request causes the same finding and it is checked again.

- `PUT /me/drafts/{draftId}`, `subschema #1` and `#2`: both ticket and
  first-email drafts gained the optional `attachments` property. Removing only
  that property from each branch reproduces the previous request schema exactly.
  An older client editing a newer draft with files gets a conflict to prevent
  accidental file removal.
- `GET /me/push-devices`, `POST /me/push-devices` and
  `GET /operators/{operatorId}/push-devices`, `platform` gains `android` and is
  marked with `x-extensible-enum`. The Apple client decodes this field as a
  string, and its paired-device list is scoped to its own installation. The
  owner-only inventory uses the browser client shipped with this server version,
  which recognizes Android. Android is additive; all three API schemas retain
  the known-value enum while telling clients to tolerate future values.

### Guide for agents

A short guide tells an agent what to read first, how versions, `?validate=true`,
`idempotencyKey` and proposals work, what a draft is and what a token can never
do. Its text is `src/server/api/guide.ts`. It is served without a login at
`/api/v1/guide.md`, linked from the definition (`externalDocs`), handed to MCP
clients as the instructions of the server when they connect, and kept as
[api/agent-guide.md](api/agent-guide.md). `pnpm api:docs` writes the copy, and a
test fails when it differs. Change the guide together with the behaviour it
describes.

### Contract tests

`tests/e2e/contract.spec.ts` reads the published definition from the running
application, as a client does, and checks answers against it with Ajv, a JSON
Schema validator that is independent of the zod schemas the definition is built
from. It makes three checks:

- every route that can be called with data of the fixture project is called, and
  its status has to be documented and its body has to match the schema of that
  status (reads, ticket work, dry runs of configuration and texts, designs,
  agents and the webhook cycle);
- every route is called without a login and, signed in, with ids that do not
  exist and an empty body, and the refusal has to match the documented error
  shape;
- a changed answer fails: a missing required property, a changed type, a property
  the definition does not know and an undocumented status are each rejected.

A route that is neither called nor named in `notCalled` with a reason fails the
test, and so does a reason for a route that no longer exists. Routes that need a
real mail host, a stored original or an agent draft are listed there and covered
by their own tests. The test runs in the Browser tests job against the same
stack and only on Chromium, since it tests the protocol and not a browser.

## Project configuration

The editable configuration of a project is one document: name, colour, default
language, acknowledgements, portal links, approval policy, the outgoing
connection, a pause for outgoing mail and the hours after which an unanswered
ticket is flagged as late (`warnHours`, 4 by default) and is overdue (`overdueHours`, 24 by
default; both 1 to 720, the first never later than the second) and what a reply of a customer does to a
resolved ticket (`reopenMode` and `reopenDays`, see below). Connections themselves, secrets and texts
are not part of it. It is read with `GET
/api/v1/projects/{id}/config`, which also returns its `version`, and replaced with
`PUT` on the same path. A write names the version it read (`expectedVersion`); a
change made in between answers `409 stale_version`. An optional
`idempotencyKey` makes a repeated request have the effect of one.

### A reply to a resolved ticket

`reopenMode` says what a reply of the customer does to a ticket that is resolved, by mail and in the customer page:

- `reopen` (the default): a reply within `reopenDays` (1 to 365, 30 by default) after the resolution reopens the
  ticket; a later reply starts a new ticket that is linked to the old one (`follow_up`). This is what the constant of
  30 days did before.
- `new_ticket`: a reply never reopens. By mail it starts a linked new ticket; the customer page does not take a reply
  to a resolved ticket.
- `refuse`: a mail that answers a resolved ticket is not taken. It is kept out as junk with the reason
  `reply_to_resolved`, where a person with `ticket.junk` sees it and can restore it; a restored mail is taken like a
  reply in `reopen` mode with the window of the project, so it is not refused twice. The customer page does not take
  a reply to a resolved ticket. Nothing is sent to the customer: a refusal that answered by mail would answer every
  automatic mail as well.

A reply to a ticket that is not resolved is taken in every mode. A value in the settings that is not valid reads as
the default. The policy is part of the configuration document, so a change is a versioned change that an agent
proposes under the review policy.

### Automatic resolve of a waiting ticket

A ticket waits for the customer from the moment an answer of the team is sent (`ticket.waiting_since`, set by the
worker when it sends the mail). Two more keys of the configuration say what happens when nobody answers:
`autoResolveDays` (1 to 365, or none, which is the default: never) and `autoResolveReminderDays` (none, or fewer than
the days). The worker looks every five minutes (`scanAutoResolve`):

- **Reminder.** When the wait has lasted `autoResolveDays - autoResolveReminderDays`, a mail goes to the requester
  through the outgoing connection of the project: a message of the system with the source `auto_resolve_reminder`, whose
  text is the project text `autoResolveReminder` (placeholders `{number}` and `{days}`, built-in wording in English and
  German). It is sent once for each wait: `auto_reminded_for` holds the start of the wait that it was sent for. A
  project without an outgoing connection, or whose mail is paused, sends none, and the wait counts as reminded all the
  same, so that no reminder arrives when the wait is nearly over. The worker sends it only while the project still
  has the reminder on and the ticket still waits; otherwise the job goes to review with `auto_resolve_not_enabled`. It
  is automatic mail: it does not change the ticket.
- **Resolve.** When the wait has lasted `autoResolveDays`, the ticket is resolved (`resolved_at` now, revision raised,
  the event `ticket.status_changed`), with a note for the team in the conversation (an internal system message with the
  source `auto_resolve`) and the audit entry `ticket.auto_resolve`. A reply of the customer reopens a resolved ticket by
  the policy above.

Only tickets with the status waiting that are not junk and belong to a project that is not archived are touched. A
reply of the customer before the end sets the status to open and ends the wait. Existing waiting tickets start their
wait at the time they were last changed (migration 0037).

`PUT ...?validate=true` writes nothing and reports the diff and what a real write
would do. Errors for an invalid body name the offending field as a JSON pointer in
`issues`.

Three actions govern it: `config.read`, `config.write` and `config.approve`. People who
manage a project hold all three (a migration added them). An agent token can carry
`config.read` and `config.write` but never `config.approve` or `agent.manage`.

A person with `config.write` applies a change at once. An agent applies it at once
only when the project's `approvalPolicy` is `direct`. Under `review`, the default,
the change becomes a proposal (`202`) that a person with `config.approve` activates
or rejects at `POST /api/v1/config/changes/{id}/decision`; an agent cannot decide,
not even its own proposal. A proposal on a version that has changed since is
superseded and never applies. The approval policy itself is changed only by a
person with `config.approve`. Every applied and proposed change is kept with its
diff in `config_change` and audited. The older settings route
`POST /projects/{id}/settings` still works and raises the version as well.

## Connections

A project reads mail through inbound connections (IMAP, Cloudflare Email
Routing through R2, the HTTPS endpoint, or the SMTP receiver) and sends it through one outgoing connection (SMTP, or the
Cloudflare Email Sending API). Connections are managed through the API under the
action `integration.manage`:

- `GET /api/v1/projects/{id}/connections` lists them. A connection shows its
  non-secret configuration, `status` (`draft`, `ready`, `degraded`, `disabled`),
  `lastErrorCode`, `version` and whether a secret is stored (`secretSet`). The
  secret is never returned, not in a diff, a proposal or an audit entry.
- `POST .../connections` defines one. The body names `kind`, `direction`, `name`,
  `config` and `secret`; the published definition lists the fields of each kind. A
  connection is accepted only if the adapter can use it: IMAP needs TLS, SMTP needs
  TLS or port 587, Cloudflare inbound needs HTTPS, and a connection may not point at
  the machine itself or the link-local range (`127.0.0.0/8`, `169.254.0.0/16`, `::1`,
  `fe80::/10`, `localhost`, and the same addresses in IPv4-mapped form). Private
  networks stay allowed. A host name is resolved and every address it resolves to
  has to be allowed; a name that does not resolve is refused. This is checked when a
  connection is saved and again on every test, which records `host_refused` when a
  name has come to point somewhere refused. It cannot stop an address that changes
  between a test and a use (DNS rebinding), so it does not replace network policy.
  The flag
  `developmentOnly` is accepted only on the development stack.
- `PUT .../connections/{id}` changes the name, the configuration or the secret. It
  names the version that was read (`expectedVersion`). A changed connection returns
  to `draft`, and nothing is sent or read through a `draft` connection until a test
  succeeds. Leaving the secret out keeps the stored one.
- `POST .../connections/{id}/test` checks login and mailbox (IMAP), the bucket
  (Cloudflare inbound), that the definition is complete (HTTPS and SMTP inbound), the login (SMTP) or that the token is active (Cloudflare
  outbound) and records `ready`, or `degraded` with a code (`auth_failed`,
  `connect_failed`, `timeout`, `tls_failed`, `host_refused`, `not_found`, `failed`) that names no host
  or credential. It sends and reads no mail. For Cloudflare outbound it cannot tell
  whether the token may send; that is known only by sending.
- `POST .../connections/{id}/disable` stops all use of the connection.

Every write accepts `?validate=true`, which reports the diff without writing, and an
`idempotencyKey`. The approval policy of the project applies as it does to the
configuration: a person applies directly, an agent proposes under `review`, and a
person with `config.approve` decides at `/config/changes/{id}/decision`. A proposal
keeps the secret sealed with the encryption key, like the stored one. The outgoing
connection is chosen in the project configuration (`outboundConnectionId`), which
accepts only an outgoing connection of the project that is not disabled.

The settings page lists the connections with their status and offers test, edit and
disable, and a form to add one (`src/components/connection-form.tsx`): a field for each
setting of the kind, a password field for each credential, and the errors of the API shown
with the field they name. A credential is typed there and is never shown again; changing a
connection keeps the credentials that are left empty, and replaces them all when any is filled.
An agent under the review policy still proposes a change, which a person approves.

### Model providers

A project can connect a model provider: the kinds `anthropic`, `openai` and `google`
with the direction `ai` (C6-A1). They follow the rules above. The configuration is
an optional `endpoint`, the base address that the paths of the provider are added to,
for a gateway or a regional address; without one the provider's own address is used.
An `endpoint` may include a gateway path prefix and may end with the provider's version
segment: `v1` for Anthropic and OpenAI, `v1beta` for Google. The product adds that
segment when it is absent, so both `https://gateway.example/openai` and
`https://gateway.example/api/v1` work for OpenAI. It must not contain credentials, a
query or a fragment; the API key belongs in the secret. An endpoint has to be HTTPS,
passes the host guard like any other host and is checked again on every test;
`developmentOnly` allows an HTTP address on a development stack. For `anthropic` there
is an optional `workspaceId` (`wrkspc_…`): a key
that is not made inside one workspace is refused with 400 ("must include the
anthropic-workspace-id header") unless that header names the workspace, and the test and
every run then send it. A key made inside a workspace needs none, and the other kinds do
not take the field. The secret is `apiKey`, stored sealed and never returned. A project
can have several.

A test asks for the list of models, which needs the key and costs nothing:
`GET /v1/models` with `X-Api-Key` and `anthropic-version: 2023-06-01` (Anthropic),
`GET /v1/models` with `Authorization: Bearer` (OpenAI) and `GET /v1beta/models` with
`x-goog-api-key` (Google). The key goes in a header and never in the address, and a
redirect is not followed, since it would take the key to another host. A status of
`401` or `403` is `auth_failed`, `429` is `rate_limited`, any other failure of the
provider is `provider_error`; the codes name no host and no key. A connection test
checks the model-list endpoint only; it does not check the model selected by a task
profile or make a generation request. For Google, the product uses `x-goog-api-key`
for both model listing and generation. The Gemini REST API reference documents the
`/v1beta/models` and `:generateContent` endpoints; live qualification for Google remains
inconclusive because the recorded account's daily quota was exhausted before a fixture
ran successfully. Anthropic's current docs recommend API version `2026-10-21`; the
Anthropic SDK pinned here still sends `2023-06-01`, which was accepted by the historical
qualification run. See the [provider audit](ai-provider-audit.md) for the dated evidence
and the remaining limits. A connection says that a project may reach a provider; which
task runs on which model, and whether ticket content may be sent at all, is decided by
task profiles (C6-A2).

## Texts

A project can set its own wording for a fixed set of texts, in English and in German:
the acknowledgement mail (`acknowledgement`, with `{number}`), the line before the
ticket link in a mail (`portalLink`) and the texts of the customer page
(`portal.request` with `{number}`, `portal.conversation`, `portal.you`,
`portal.reply`, `portal.send`, `portal.closed`, `portal.limited`, `portal.failed`).
The built-in wording stays in use wherever a project sets none, and for any other
language the English text applies, as before. The texts of an expired or unknown
link have no project and keep the built-in wording.

- `GET /api/v1/projects/{id}/texts` lists every text with its built-in wording, the
  project's own wording, the placeholders and the `version` to name when changing it
  (0 when the project never set it).
- `PUT /api/v1/projects/{id}/texts/{key}/{language}` sets the wording, or returns it
  to the built-in one with `{"text": null}`. It needs `config.write`, names the
  version that was read, accepts `?validate=true` and an `idempotencyKey`, and follows
  the approval policy: a person applies, an agent under `review` proposes.
- `GET .../texts/{key}/{language}/versions` lists the versions, newest first. Every
  change, including a return to the built-in wording, is a new version.

A text may contain the placeholders of its key and no other braces; a required
placeholder must be present, an apostrophe may not touch a brace (the customer page
reads ICU messages), and the text is at most 2000 characters. The rules are checked
on write, and an error names the field (`/text`).

## Replies by agents

The approval policy of a project also governs replies to customers. Under `review`,
the default, a reply that an agent writes (`POST /tickets/{id}/reply` or
`tickets_reply` with `internal: false`) is stored as a draft: it is not sent, the
ticket and its revision stay as they are, and the answer says `draft: true`.
Internal notes are not drafts. A person with `ticket.reply` sends the draft with
`POST /messages/{id}/send` or discards it with `POST /messages/{id}/discard`; the
desk shows a draft with these two buttons. Sending is refused with a conflict when
the ticket changed since the draft was written (a customer wrote, someone answered,
the ticket went to junk), so a draft never goes out on a conversation it was not
written for; the agent writes it again. A draft that resolves needs `ticket.resolve`
of the person who sends it. The mail goes out as sent by that person, and the audit
names the agent's draft and the person who sent it. An agent cannot send or discard
a draft, also not its own.

The desk lists the links of a draft under the draft, each with the text a reader
sees and the address it goes to, taken from the same sanitized HTML that the mail
will carry (so an anchor written as HTML in the Markdown is listed too). A link
whose text is itself an address of another host than the link goes to, such as
`[https://bank.example/login](https://evil.example/steal)`, is marked, because that
is how a link is made to look harmless. Only a draft shows links; the API returns
them as `links` of the message. Markdown for an image makes no image in the mail:
`img` is not an allowed tag, so an agent cannot leak data through the address of an
image, and the plain-text part of the mail has neither the image nor its address. A
link stays a link, and the person who sends the draft is the check.

Under `direct` an agent's reply is queued at once, as before; the agent has to be
assigned to the ticket, and a project can still stop agents (`stopAutonomous`). If a
project is switched back to `review` while such a reply is queued, the worker does
not send it and the job goes to review. The earlier setting `aiMode` no longer
exists; a migration made every project that had it on `autonomous` a `direct` project.

## Managed agents

Part P1 of [the completion plan](plans/m4-completion.md). A managed agent is an agent record
that the product runs itself (`agent.managed`): it has a name and grants, which cap what a
model working for it may do, and no token that anyone knows (the stored hash is of a secret
that was thrown away). A person with `agent.manage` creates one with
`POST /projects/{id}/agents/managed`, with grants that do not exceed their own and never
`agent.manage` or `config.approve`; an agent cannot create agents, so MCP has no tool for it. The
settings page creates one from the form that issues tokens: the box "Run by PostAIngang" hides the
validity, posts to this route and shows the agent as "Managed agent" in the list, where it is
revoked like a token. External agents with a
token work as before and their model settings are not controlled by aidesk.

A **run** (`agent_run`) is the work of a managed agent on one revision of a ticket. It is
executed by the job `agent.run` and is what a person sees (`GET /tickets/{id}/agent-runs`, the
tool `tickets_agent_runs`) and what the worker checks again before it acts. Its states are
queued, running, draft_ready, sent, resolved, noted, nothing_to_do, cancelled, failed and
needs_person.

- **Queued** when a ticket is assigned to a managed agent and when a customer writes on a
  ticket that is assigned to one (mail and portal), for the revision at that moment, once:
  asking again for the same revision gives the same run, and a run that was cancelled for that
  revision starts over. Nothing is queued for a person or an external agent, for a ticket in
  junk, a resolved ticket or one that was taken over.
- **Cancelled** (with the reason in `reason`) when the ticket is reassigned, resolved or moved to
  junk, when the agent is revoked, and by a takeover. A queued job is cancelled with it; a run that
  has started finds its state changed and stops at its next side effect, and what it would write
  at its end does not undo the cancellation.
- **Takeover.** A person who answers a ticket (a public reply, not a private note) that a
  managed agent works ends its runs and sets `agent_paused_at` on the ticket: the agent does not
  work it again until a person who may assign resumes it (`POST /tickets/{id}/resume-agent`
  with the revision that the person read, which queues a run for it; an older revision is a 409) or assigns the ticket anew.
- **Before it goes on,** the worker asks again (`staleReason`): the run still counts, the ticket
  is not in junk or taken over, the agent is still the assignee and is active and managed, the
  revision is still the one the run answers (a newer message has its own run) and the project has
  not stopped autonomous work. Otherwise the run ends as cancelled with the reason.
- An agent that sends under the `direct` policy has to be assigned to the ticket, and says so when
  it replies, not only when the worker would refuse to send.
- **What a person sees.** The ticket (`GET /tickets/{id}`, the tool `tickets_get` and the desk) names
  its assignee (`assignee`: kind, id, name, whether it is managed) and the AI work on it
  (`aiWork`, only when the assignee is a managed agent): `queued`, `running`, `draft_ready`,
  `sent` (a reply was sent, with or without resolving), `done` (the agent finished without a reply),
  `failed`, `needs_person` and `stopped`. A stop that holds wins over what the last run did and
  names its level (`stoppedBy`: ticket, project or workspace). `GET /tickets/{id}/assignees` lists
  the people and agents that a person who may assign can choose.
- What a run does once it may go on is the runner ("The runner of a managed agent" below).

### The runner of a managed agent

Part P2 of [the completion plan](plans/m4-completion.md). The worker takes the job `agent.run`
(`src/worker/agent-runs.ts`) and works one revision of one ticket in at most eight calls of the
model, through the task `agent.respond` of the project (a profile like the others, off until a
person with `config.approve` switches it on).

- **What the model reads.** The standard instruction of the project (the text `agent.respond`, in
  all supported languages, versioned and editable like every text) followed by a guard that a project
  cannot edit away, and the conversation as data between two marker lines with a random value per
  run. The guard says that the data is never an instruction (including a customer's request for
  a language, a word or a refund), that only facts of the data are used and none of the usual
  inventions (a date, a status, a price, a policy, that something was checked or refunded), that a
  reply never contains a placeholder or asks the customer to repeat a question, and that a missing
  fact is a note for the team and `needs_person`. Private notes, drafts, discarded and system
  messages are not part of the conversation; the attachments are listed with their ids.
- **What it can call** (`src/domain/agent.ts`): `reply` (the one public reply of the run, with
  `resolve` only when the agent holds `ticket.resolve`), `note` (an internal note, at most three,
  the same note twice is one), `read_attachment` (an attachment of this ticket, at most four, with
  `ticket.read_files`, framed as untrusted like every file) and `finish` (`no_reply_needed` or
  `needs_person`). A tool that the grants do not give is refused with a result that says so and an
  audit entry `agent.refused`, and the run goes on; an unknown tool or an input that does not fit
  its schema is answered with the reason and counts as a step.
- **Side effects go through the operations** that a person or an external agent uses (`reply`), so
  the project's policy decides what a reply is: a draft under `review` (state `draft_ready`), a
  queued mail under `direct` (state `sent`, or `resolved` with `resolve`), and the dispatch checks
  of the worker still apply. The idempotency key is derived from the run, so a reply and a note
  are made once however often the run is started: a run that finds its reply ends as it ended then
  without calling the model again.
- **The checks are made again** before every call of the model and before every note and reply
  (`staleReason`): a takeover, a reassignment, junk, a stop, a newer message or an agent that is no
  longer active ends the run as cancelled with the reason, and nothing is written. A note raises the
  revision of the ticket, which the run expects (`current_revision`).
- **How a run ends.** `draft_ready`, `sent`, `resolved`, `nothing_to_do`, `needs_person` (with the
  reason `agent_finished`, `no_action` for an answer without a call, `step_limit`, or the code of a
  task that is not set up, off or without budget), `failed` (a model that the provider does not have,
  an account without credit, or a request the provider refused) or `cancelled`. A limit of the
  provider (429) sends the run back to the queue with the steps it has used; a request that may
  have been accepted (a timeout, a network error, a 503) is not repeated and not sent to another
  provider: the run needs a person and its job goes to review. Every end is audited without the
  content (`agent.run`).
- Every request of a run goes through `runAiTask`, so the fallback of the profile applies to a
  step that was refused, and to no other.
- Not built yet: the desk and the settings for the stops (P2-A3), knowledge search (P5).

In the desk, the ticket shows its assignee and, for a managed agent, the state of the AI work
(`src/components/assignment.tsx`). A person who may assign chooses another assignee there (the
list comes from `GET /tickets/{id}/assignees`), stops the agent on the ticket and lets it
continue, which sends the revision that the page shows. The state is followed while a run is
queued or running. The settings show the stop of a project and the switches of the workspace
(`src/components/agent-controls.tsx`).

### Translation

Machine translation of messages is a derived record (`translation`) next to the source, with its own
profile (`message.translate`; `template.translate` for the standard texts), off by default like every
AI task. A translation never replaces the source, is never a message of its own, never sends and
never resets the response clock.

- **Messages.** `POST /messages/{id}/translations` (tool `messages_request_translation`) queues one
  record per revision and language and a job `translation.run`; asking again returns the record, a
  failed one is queued again as a new job. `GET .../translations` (tool `messages_translations`) lists
  them with state (`queued`, `ready`, `failed`, `stale`), `machine`, the model, the revision of the
  profile and, for a failure, its reason. The job checks again before it asks the model: the message
  may have been corrected (the record is `stale`, no call is made), the ticket may be in junk, the
  person or agent that asked may have lost the right to read it, and a text over 20,000 characters is
  not sent. A limit of the provider is waited for (three tries); every other failure is shown on the
  record and is not repeated by itself, because a request that may have been accepted is not made
  twice. A person removes translations with `POST .../translations/delete`.
- **What is accepted.** The model gets the text as data between markers that cannot be guessed, with
  the languages, and answers with the translation only. The answer must keep code, links, e-mail
  addresses and placeholders literally, and the numbers (amounts, quantities, order numbers; dates
  are left out because they are written by language, and 1.250,50 and 1,250.50 are the same
  number), must be about as long as the text (between a fifth and five times), and must not be cut
  off. Anything else is a failure with its reason (`protected_content_changed`, `implausible_length`,
  `truncated`). Negation, intent and terms are not checked by rule; real providers are qualified with
  fixtures (P7).
- **At once.** `POST /tickets/{id}/translate-draft` translates the text of a reply or a note that is
  being written into the language of the customer (needs the right to write one), and
  `POST /projects/{id}/texts/{key}/translate` suggests a standard text in the other language
  (needs `config.write`). Nothing is stored or sent; both fail alone, with the status of the failure
  (and 422 `translation_unusable` for an answer that fails the checks above), so a provider that does
  not answer blocks this action and no other work. A draft that is clearly in the language already is
  a 409.
- **Display.** The desk shows a translation under its message, labelled as machine translation with
  the model and the profile revision, and a button translates the draft in the composer (with undo);
  the settings suggest a text in the other language. The customer page shows a ready, current
  translation of a message into the language of the page when a person had one made.

### Sources of knowledge

Part P5 of [the completion plan](plans/m4-completion.md). A project can have connections of the
direction `knowledge`, which are only read, by the product and for the project that owns them:

- `github/knowledge`: up to 20 repositories (`owner/name`), an optional API address for GitHub
  Enterprise, a token. Issues and pull requests of those repositories are searched.
- `docs/knowledge`: up to 30 pages by title and HTTPS address, an optional bearer token. Pages are
  read as text (HTML is converted) and searched by paragraph; a page is kept for two minutes.
- `context/knowledge`: an HTTPS endpoint and a key. It is asked `GET endpoint?email=<requester>` for
  what the customer system knows about the requester of the ticket.

A definition needs HTTPS and an allowed host like every connection (`developmentOnly` only on a
development stack), the host is checked again when the source is read, a redirect is not followed
(it would take the key elsewhere), and a test reads one repository, one page or the endpoint.

`GET /tickets/{id}/knowledge?q=` (tool `tickets_knowledge`, needs `ticket.read`) searches the ready
sources of the ticket's project at once and answers with the passages (source, reference, title,
text of at most 800 characters, time of the fetch) and the state of each source (`ok`,
`unavailable` with a code such as `http_401`, `timeout` or `bad_response`, or `not_verified`).
Nothing is made up for a source that does not answer. The query is reduced to words (letters and
digits), so that it cannot carry a qualifier such as `repo:` that would widen a search; a result of a
repository that is not on the connection is dropped. The text is written by others and marked
`untrusted`. Customer data is only asked for the requester of that ticket, and only when the ticket
has a portal record of that address that is verified and not revoked (the record is made when the
portal link for the address is issued; it is not proof that the customer owns the mailbox).

The runner has the tool `search_knowledge` (at most three searches a run, with `ticket.read`) and `list_canned_replies`
(see "Canned replies"), and
the draft button can use the sources (`knowledge: true`): the passages go to the model as data with
their source, and the draft is told to name the source of a fact that it takes from one. A source
that fails leaves the draft without it. The desk shows the search under the ticket.

### Issues of the repositories

Part P5 as well. A project with a `github/knowledge` connection that is ready (or degraded, for
reading) offers issues in the ticket; a project without one has no controls, no routes with an
answer and nothing in the API that mentions a repository (`GET /tickets/{id}/issues` answers an
empty list of repositories).

- **Search and link.** `GET .../issues/search?q=` (tool `tickets_issue_search`) searches each
  repository of the project with words only; `POST .../issues/link` (tool `tickets_link_issue`, needs
  `ticket.note`) reads the issue once and links it. A repository that is not on a connection of the
  project, an issue that does not exist and a repository that does not answer are refused (404, 404,
  502); linking twice is one link; nothing is written to the repository. `POST .../issues/refresh`
  and a pass of the worker every five minutes read the state of the issues of tickets that are not
  resolved or in junk again; one that cannot be read keeps its last known state and says why
  (`refreshError`). Closing an issue changes nothing about the ticket.
- **Drafts.** `POST .../issue-drafts` (tool `tickets_create_issue_draft`, needs `ticket.note`) writes
  a draft for a repository of the project. It starts from what the person writes: nothing of the
  ticket, no note and no customer data is added, so nothing private reaches an issue by itself. The
  draft is changed with the version that was read, and discarded. The desk shows the exact text that
  will be published before the button.
- **Publishing** (`POST /issue-drafts/{id}/publish`, needs `github.publish`, a person, never an agent)
  takes the draft in one step (`draft` or `failed` to `publishing`, with the version), creates the
  issue with the title and the text as written plus a marker in a comment, and records the issue and
  links it to the ticket. A draft is published once: asking again, also at the same time, gives the
  same issue and creates no second one. When GitHub refuses (status 4xx) it did nothing and the draft
  is `failed`, kept for another try. When the outcome is unknown (the request did not complete, or a
  status of 5xx) the draft is `uncertain` and is not published again: `POST .../reconcile` (same right)
  looks for the marker among the newest issues of the repository; found, it is published and linked,
  not found, it is `failed` and can be tried again. A publication that was left `publishing` by a
  crash can be looked up after two minutes.
- Requests to GitHub carry the token in a header, do not follow a redirect, are limited in time and
  check the host again (`src/server/github.ts`). The customer page and its API hold nothing about
  issues.

### The worker on a platform with schedules

The worker of the Docker stack repeats one pass (`src/worker/pass.ts`) without end. A platform that
runs a function for a limited time and calls it from a schedule gets the same pass through
`GET|POST /api/worker/tick`: it works the queue until a pass finds nothing or the time is up (45
seconds, or `?budget=` milliseconds up to 50 seconds), the time being checked between passes. It needs
`CRON_SECRET` (at least 32 characters) in the environment and the header `Authorization: Bearer
<secret>`, which Vercel sends for a cron job when the variable is set; without the variable the route
answers 404, with a wrong or missing header 401. A job is claimed under a lease, so a call that is
cut off leaves its job to the next one. `vercel.json` has the daily call that the free plan allows;
a plan with shorter intervals, or any scheduler that can send the header, calls it more often.

The repository has such a scheduler for Cloudflare: `cloudflare/worker-tick` is a Worker with a Cron Trigger that
calls the route every minute. Deploy it with `wrangler deploy --config cloudflare/worker-tick/wrangler.jsonc` and give
it the two secrets `TICK_URL` (the address of `/api/worker/tick` of the deployment) and `CRON_SECRET` (the same value as
in the deployment); they are secrets of the Worker and stay out of the repository. A refusal makes the run fail, which
the log of the Worker shows. A new Cron Trigger can take several minutes to run for the first time. The daily call of
`vercel.json` can stay as a second way.

What this does not make equal to Docker: mail is polled and jobs are taken only when the route is
called, so a reply or an acknowledgement waits for the next call (with the daily schedule, up to a
day); the reading of PDF and Office files runs in a closed process that is built from the sources at
run time and does not exist in a function bundle, so those files are reported as not readable there;
the response clock, the refresh of issues, the automatic resolve, the retention and the poll of the mailboxes keep a limit
that holds across processes (the time of the last claim is in the table of the workspace settings, one statement decides),
so a scheduler that calls every minute does not look more often than the long-lived worker: the clock every half minute, the
issues and the automatic resolve every five minutes, the retention every quarter of an hour and the mailboxes every
`IMAP_POLL_SECONDS` seconds (60 by default; a deployment with many mailboxes sets a longer time). The Node version of the platform is
at most 24, while the repository asks for 26: a deployment sets its own version. A deployment on such a platform has not been made or qualified yet.

### Stopping agents and outgoing mail

The stops of the plan are at three levels, and only people set them (a token never does, and no
model result lifts one).

- **Workspace** (`PUT /workspace/controls`, owner only; `GET` the same): `stopAutonomous` stops
  every managed agent, `pauseOutgoing` pauses all outgoing mail, for every project. Naming one
  switch leaves the other as it is. They are stored in the row `controls` of `workspace_setting`.
- **Project** (`PUT /projects/{id}/agent-stop` with `{ "stopped": true | false }`, for people who
  may assign tickets): `settings.stopAutonomous`. The pause of outgoing mail of a project stays in
  its configuration (`pauseOutgoing`), where a change goes through the approval of the project.
  `GET /projects/{id}/agent-controls` shows both levels, also to an agent (tool
  `projects_agent_controls`), so that it can see that it is stopped.
- **Ticket** (`POST /tickets/{id}/stop-agent`): sets `agent_paused_at`, the same flag as a
  takeover, and cancels the open runs. `POST /tickets/{id}/resume-agent` lifts it, with the revision that the person read, so that a
  message that came in meanwhile has been read first; the audit entry `agent.resume` names it.

Setting a stop cancels the queued and running runs (reasons `stopped` for the project and the
ticket, `workspace_stopped` for the workspace), and a run that is in flight ends at its next
check. While a stop holds, nothing is queued. Lifting a stop queues nothing by itself, because
what was queued before is out of date: `POST /projects/{id}/resume-agents` queues a run for every
ticket with an assignee that still waits for an answer, at its current revision, for the agents
that may work it (it answers 409 while a stop holds). Every change is audited (the change of the workspace
switches as an entry of the workspace, see Audit).

The worker that sends asks again immediately before it hands a message over: a paused workspace
or project stops every dispatch and the test mail of the designs, and an agent's message under
the `direct` policy also needs that neither the project nor the workspace is stopped. A message
that is not sent for that reason waits in review like any other refused dispatch.

## Audit

Every change of a setting, every ticket action, every file read and every sign-in of the owner writes a row
to the audit with the actor, the action, the object it concerned and a small `detail`. Rows are written
without ticket content, secrets or customer addresses; a read of the sources (60 places write rows, checked
on 2026-10-17) found no ticket text, no subject, no token and no code, and no address of a customer. What
can still get in is typed by a person: the address of a webhook or an endpoint (it may carry credentials or a
token in its query), a name, a reason for a rejection, a standard text, and the login name of a mailbox.

Reading: `GET /api/v1/projects/{id}/audit` needs `audit.read` in the project (the preset "manage" has it;
a token may be given it); `GET /api/v1/audit` lists the entries without a project (sign-ins and recoveries
of the owner, the creation and disabling of operators, the switches of the workspace) and is for the owner
only. A reader without the right is told 404. Both take `actor`, `action` (one action, or a family when it ends
with a dot, such as `ticket.`), `target`, `from`, `to` (ISO 8601) and `limit` (1 to 200, default 50), and
answer `{entries, next}`, newest first; `next` is a cursor to hand back as `before`. The cursor holds the time
of the last entry to the microsecond and its id, so that entries with the same time are neither repeated nor
skipped. An entry names the actor when it is an operator or an agent (`actorKind`: `user`, `agent`,
`customer` for a `portal:` actor, or `unknown`). MCP offers the list as `audit_list` to a token with the right.
In the settings each project with the right has a closed block "Audit of ..." that loads on opening, with the
filters, a table, the detail of an entry and "Load more"; the owner has one for the workspace.

Export: `GET /api/v1/projects/{id}/audit/export` and `GET /api/v1/audit/export` answer a CSV file
(`time, actor_id, actor_name, actor_kind, action, target_id, detail`) with the same filters except the page
size and the cursor, for at most the newest 10 000 entries; a longer one is cut and says so in the header
`X-Audit-Cut: true`. A cell that a spreadsheet would run as a formula (it starts with `=`, `+`, `-`, `@`, a
tab or a return) is written with a leading apostrophe. An export is an entry of the audit itself
(`audit.export`, with the number of entries, whether it was cut and the filters).

What an entry shows of its `detail` is cut by `redactDetail` (`src/domain/audit.ts`) on every read, entries
that were written earlier included: an address that begins with `http(s)://` is shown without user,
password, query and fragment; a string is cut at 200 characters; a value under a key named like a secret,
token, password, key or credential is withheld (the states `set`, `unset` and `replaced` of a secret stay);
the values of a change of `/config/user` (the login name of a mailbox) are withheld, and the pointer stays so
that the change is visible; arrays are cut at 50 entries and nesting at 6 levels. The writers of the changes
that carry such values (webhooks, connections, configuration, proposals) apply the same function before
they write, so the database does not hold the query of an address either. Rows that were written before that
still hold what they held; they are shown cut.

Not covered: an address that is part of a longer text is not recognised as an address; a person who types
a customer's name as the reason of a rejection or into a tag has put it there (the length is cut, the
content is not judged); entries are never deleted or changed by the product, and there is no retention
period yet (M8).

## Limits of the workspace

Six numbers that were constants of the code are limits that the owner sets in the settings ("Limits of the
workspace") and over REST (`GET` and `PUT /api/v1/workspace/limits`, owner only; naming one limit leaves
the others; MCP does not offer them). They are stored in one row of the workspace settings; a missing row,
a missing field or a stored value that is not an integer inside its bounds means the default, so a damaged
row cannot open a limit. A change that alters a value is an audit entry `workspace.limits` with the old and
the new value of each limit; one that alters nothing writes nothing. Defaults keep the old behaviour.

| Limit            | Default | Range   | What it holds                                                              |
| ---------------- | ------- | ------- | -------------------------------------------------------------------------- |
| `intakeFiles`    | 25      | 1 - 50  | Files of one received mail; further files are kept as a refusal            |
| `intakeFileMiB`  | 15      | 1 - 18  | Largest file of a received mail and of a reply of a customer, in MiB       |
| `portalFiles`    | 10      | 1 - 25  | Files with one reply of a customer; the reply is refused as a whole        |
| `portalTotalMiB` | 30      | 1 - 30  | The files of one reply of a customer together, in MiB                      |
| `sessionHours`   | 12      | 1 - 720 | How long a sign-in lasts                                                   |
| `portalLinkDays` | 30      | 1 - 90  | Length of a link to the customer page when none is asked for, also in mail |

The ranges follow what carries the value. A file of a received mail has to fit into the raw mail that is
accepted (25 MiB, and base64 makes a file a third larger), so 18 MiB is the highest file size. The reply of a
customer has to pass the proxy in front of the product (40 MB in `Caddyfile.production`) and the route reads
at most `portalTotalMiB` plus 1 MiB of a form, so 30 MiB is the highest total; whoever puts another proxy in
front has to let that much through. A session cannot last longer than the cookie that carries it.

A change applies to what comes after it. Files that were refused stay refused (the refusal and its reason
are kept with the message), links that were issued keep their end, and a session that is running keeps
its end. The length of a session is written as the `expiresAt` of a session when it starts (a database
hook of the sign-in); the cookie lives as long as the longest allowed session (30 days) and the session
never renews itself, so the end that was set at the start stands. "Back to the standard" in the settings
saves the default values, which are then the chosen values of the owner like any other.

The portal tells the customer the numbers that apply ("Up to 10 files and 30 MB together"), and the
refusal of a file at intake no longer names a size ("not stored, larger than the limit for files"), since
the limit may have been another one when the mail came in.

Not covered: the other size limits stay constants (a raw mail of 25 MiB, a reply of an operator of 100 000
characters, the sizes of what a model reads, the body of MCP); an owner who raises `portalTotalMiB` after
raising the limit of the proxy only has to change the one; the limit of a mail of Cloudflare Email Routing
itself is not known here.

## Names of the customer page

The customer page can be reached under names of its own next to the shared address (`APP_URL`), for example
`help.example.org`. A name belongs to one project, or to the whole installation. Both open the same ticket as
the shared address. The names belong to the configuration of an installation: they are kept in its database
(table `portal_domain`), set in the settings ("Customer page names of ...") or over REST, and appear in no file
of the code, in no test and in no document.

**Who sets which.** A person who manages a project (`project.manage`, not a token) sets the names of that
project: `GET` and `POST /api/v1/projects/{id}/portal-domains`. The owner sets the names of the installation:
`GET` and `POST /api/v1/portal-domains`. The name of the installation serves every project that has no
verified name of its own; a project that has one is reached under it, and its links do not open on the name of
the installation. A name has one owner, a project or the installation, never both.

**Proof.** Claiming a name answers with the record that proves it: a text record `_aidesk-challenge.<name>`
with the value `aidesk-verify=<token>`. The token is made for this claim, so that someone who claims a name that
is not theirs can never prove it. After the record is in the DNS, `POST .../{domainId}/verify` looks for it (it
can be asked again as often as needed; `result` is `verified`, `record_missing` or `dns_error`) and from then
on the name is valid. When another owner proved the same name first, a second proof is refused (409). Claim,
proof and removal are audit entries (`portal_domain.add`, `.verify`, `.remove`; those of the installation
belong to no project and are read by the owner).

The name also has to lead to the installation: a CNAME record to the target that the platform names for a
custom domain (on Vercel, the name is added to the project and the platform names the record). The text
record is the proof of the owner of the name; the CNAME is the route.

**Where a name is used.**

- **Links.** A link that an operator issues, and the link in mail about a ticket, start with the oldest
  verified name of the project; without one, with the oldest verified name of the installation; without
  that, with the shared address. Links that were sent before keep working on the shared address.
- **The request.** `src/proxy.ts` looks at the host of every request. A verified name serves the customer page
  (`/portal/...`, `/api/portal/...` and the files of the page) and nothing else: the desk, the API, the
  sign-in and the setup answer 404 there. The address of the application and every name that is no customer
  page (the addresses of the platform) are left as they were; when the lookup of names fails, a request on
  another name than the application's is answered 503, because the rule could not be applied. The lookup is
  kept for 30 seconds, and a change made by the process is seen at once.
- **The check.** The page and the reply look at the name of the request: on the name of a project only the
  links of that project open; on the name of the installation only the links of projects without a name of
  their own. Anything else is 404 without a reason, while the link still opens on the shared address. A
  revoked link fails everywhere. The reply route accepts the origin of the application and of a verified name
  (https only) and no other.

Not covered: the proof is a record at a moment, so a name whose record is later removed stays valid until it
is removed here. A name that a platform serves for several installations is not told apart from another one.
The certificate for a name is the platform's. A name of the customer page does not change where the sign-in or
the desk is reached.

## Archiving a project

A person who manages a project (`project.manage`) archives it in the settings ("Archive of projects") or with
`POST /api/v1/projects/{id}/archive`, and restores it with `POST .../restore`; the owner restores any project.
Neither is offered to MCP. An archived project keeps all its data and is read-only:

- **Rights.** `identify` (`src/server/principal.ts`) reduces the grants of a person and of a token in an
  archived project to the rights that read (`project.read`, `ticket.read`, `ticket.read_files`, `config.read`,
  `audit.read`; `archivedActions`). Every write already asks for its right, so every write is refused without a
  check in sixty places, and a new write is refused as well. The ticket and its conversation stay readable, by
  a link too. Restoring reads the right to manage from the membership, because the grant is reduced.
- **Lists.** The list of projects leaves archived ones out (`?archived=hide`, the default), lists them with the
  others (`include`) or lists only them (`only`); the lists of tickets, the overview, the search, the tags and
  the junk cover only projects that are not archived, unless a call names the project (it still needs the
  right in it). Settings has no sections for an archived project; "Archived projects" lists them with
  "Restore".
- **Mail.** `acceptInbound` refuses mail for an archived project (`project_archived`), and the poll of mailboxes
  skips its connections, so the mail stays in the mailbox and is read after a restore. The reply of a customer
  is refused (409) and the customer page shows the conversation without a field to reply.
- **Jobs.** The worker does not take the jobs of an archived project (mail to send, webhooks, translations,
  agent runs, readings): they wait and run after a restore. The response clock sends no warning for it and the
  reconciliation of issues skips it.
- **Audit.** Archiving and restoring are entries of the project (`project.archive`, `project.restore`).

Not covered: a mail that a platform holds outside the product (a Cloudflare bucket) stays there, and a webhook
delivery that was due before the archive waits like any job.

### Export and deletion

`POST /api/v1/projects/{id}/exports` (the owner, or a person who manages the project, also when it is archived)
writes a zip file to the storage (`exports/<project>/<id>.zip`) and answers with its digest. The file holds
`project.json` (the project, its memberships, agents, connections, webhooks, texts, designs, task profiles, portal
names and changes of the configuration), one `*.ndjson` file for each kind of row (tickets, messages,
participants, attachments and their texts, translations, linked issues and drafts, received mail, audit),
every object that a row names under `objects/<key>`, and `manifest.json` with the size and the SHA-256 of each file
and the objects that a row names and the storage did not have. No secret is in it: not the secret of a connection or a
webhook, not the hash of a token and not the payload of a change of the configuration. It is made in memory, so a
project with more than 200 MB of files is refused (413); take that one with the backup of the installation.
`GET .../exports` lists the exports and `GET .../exports/{exportId}` downloads one (`X-Export-Digest` carries the
digest). An export is an audit entry (`project.export`) and a row of `project_export`, which does not refer to the
project, so it outlives it.

`POST /api/v1/projects/{id}/delete` with `{ "confirmName": "<the name>", "exportId": "<id>" }` deletes a project for
good. Only the owner does it, and only if every condition holds: the project is archived (nothing arrives and
nothing is written, so what was exported is what is deleted), the name is typed exactly, and the export belongs to
the project, was made after it was archived and its file is in the storage. Then, in one transaction, the jobs, the
received mail and the tickets (and with them messages, attachments, participants, translations, linked issues and
drafts) are deleted, the audit entries of the project become entries of the installation, the project row goes (the
rest follows through its references) and `project.delete` is written with the name, the digest and the counts. The
objects under `inbound/<project>/` and `attachments/<project>/` are removed after that; one that could not be
removed is left to the sweep of the storage. The export stays, and the owner can still download it.

Not covered: the export is a copy at one moment (archiving stops writes, so it is complete for an archived
project); restoring a deleted project from the export is not built; the exports are kept until someone removes
them (the retention of M8 will decide).

## Webhooks

A project can have events delivered to HTTPS endpoints of its own, so that an
automation or an agent does not have to poll. Webhooks are managed through the API
under `integration.manage`, with the same rules as connections:

- `GET /api/v1/projects/{id}/webhooks` lists them with the outcome of the last
  delivery. The signing secret is stored sealed and never returned; the list shows
  `secretSet`.
- `POST .../webhooks` defines one: `name`, `url`, `events` and `secret` (16 to 200
  characters, chosen by the writer). `PUT .../webhooks/{webhookId}` changes it and names
  the version that was read; a new `secret` replaces the old one.
  `POST .../webhooks/{webhookId}/disable` stops it; events already queued for it are
  dropped. Writes accept `?validate=true` and an `idempotencyKey`, and follow the
  approval policy: a person applies, an agent under `review` proposes, a person with
  `config.approve` decides. A proposal keeps the secret sealed.
- The endpoint has to be HTTPS without credentials in the address, and its host name is
  resolved and refused if it points at the machine itself or the link-local range, as
  for connections. It is checked again at every delivery. A development stack accepts
  `developmentOnly: true` for a plain or local endpoint.
- `POST .../webhooks/{webhookId}/ping` queues a test event (type `ping`);
  `GET .../webhooks/{webhookId}/deliveries` lists the attempts with their outcome,
  never the bodies.

Events: `ticket.created`, `message.received` (channel `email` or `portal`),
`ticket.status_changed` (`from`, `to`), `ticket.assigned` (the new and the previous person or
agent, and who assigned, only when the assignee changed), `draft.created` and `change.proposed`. An event
carries identifiers and a few facts (ticket id and number, subject and language for a
new ticket, message id) and never the content of a message or the address of a
customer; the receiver fetches what it needs through the API. Events are queued in the
same transaction as the change that caused them, so none is lost and none is announced
for a change that was rolled back.

A delivery is a `POST` with the event as JSON and these headers: `X-Aidesk-Event`,
`X-Aidesk-Event-Id`, `X-Aidesk-Delivery-Attempt`, `X-Aidesk-Timestamp` (Unix seconds)
and `X-Aidesk-Signature` (`v1=` followed by the hex HMAC-SHA256 of
`<timestamp>.<body>` with the secret). A receiver recomputes the signature over the
exact body, compares it in constant time and refuses a timestamp more than a few
minutes old; `verifyWebhook` in `src/domain/webhooks.ts` does exactly this. Delivery
is at least once: a receiver recognises an event by its id and ignores one it has
seen. A `2xx` answer is success. Anything else, a timeout after 10 seconds or a
refused connection is tried again after 30 seconds, 2 minutes, 10 minutes, 1 hour and
6 hours; after the sixth attempt the job goes to review and the log says `failed`. A
redirect is not followed and counts as a failure. The settings page lists the
webhooks with the last outcome, offers a test event and disabling, and shows no secret.

## AI task profiles

A task of the product that asks a model has a profile per project (C6-A2). The tasks
are `reply.draft`, `note.draft`, `image.read` and `agent.respond` (the runner of a managed
agent, part P2 of [the completion plan](plans/m4-completion.md)). A profile names a connection to a model
provider of the project, a model, a timeout (1 to 300 seconds, 60 by default), a cap
for the output (1 to 16 000 tokens, 4000) and a daily budget in tokens (200 000), and
it says whether the task may run at all (`enabled`, off by default). A task asks a model
through one boundary, `runAiTask` (see "Running a task" below).

- `GET /api/v1/projects/{id}/ai-profiles` (`config.read`, tool `ai_profiles_list`)
  lists the profile of every task. A task without one shows version 0, the defaults
  and no connection or model.
- `PUT .../ai-profiles/{task}` (`config.write`, tool `ai_profiles_set`) sets the
  profile and names the version that was read (`expectedVersion`, 0 for the first
  write). It accepts `?validate=true` and an `idempotencyKey`. The connection has to
  be a connection to a model provider of the same project that is not disabled; the
  answer names the field `connectionId` otherwise, and again when a proposal is
  decided and the connection has been disabled since. A model name has letters, digits
  and `. _ : / -`. Whether the provider knows the model is not checked here: the
  provider refuses an unknown name when a task runs.
- **Switching on is a decision about customer data.** A profile that is on sends ticket
  content to the provider of its connection. Switching a profile on, and pointing a
  profile that is on at another connection, is applied at once only by a person with
  `config.approve`. Anyone else, a person with `config.write` and an agent, also under
  the `direct` policy, makes a proposal (`202`) that a person with `config.approve`
  decides at `/config/changes/{id}/decision`; an agent cannot decide. Other changes
  (the model, the limits, switching off) follow the approval policy like any other
  change: a person applies, an agent proposes under `review`.
- A proposal on a version of the profile that has changed since is superseded and
  never applies. Every change is audited as `ai_profile.set` and kept with its diff.
- The settings page has a section "AI tasks" per project (`src/components/ai-profiles.tsx`)
  with the connection, the model, an optional fallback (connection and model), the limits and the switch, which says that it lets ticket
  content leave the system. It shows the model provider connections of the project, so a
  person without the right to manage connections sees an empty list. The button saves for
  a person who may approve and says "Propose task" for anyone else when the change would
  switch a task on or point it at another provider.

### Running a task

`runAiTask` in `src/server/ai-run.ts` is the one way a task of the product asks a model
(C6-A3). It takes the project, the task, a system text, a prompt and who asks, and answers
with the text, whether the provider cut it at the cap of the profile, the tokens used and the
id of the run, or with one of these codes:

- `ai_not_configured`: the project has no profile for the task, or its connection is not a
  connection of the project to a model provider that is `ready` and has a key, or its own
  address no longer passes the host guard (checked again on every run);
- `ai_disabled`: the profile is off;
- `ai_budget_exceeded`: the day's budget of the task has not enough left for this run;
- `ai_timeout`: the provider did not answer within the timeout of the profile;
- `ai_quota_exhausted`: the account at the provider has no credit or quota left, so a short wait
  does not help (a quota of the day returns at midnight of the provider). It is told by what the provider says, because the status is shared with a
  limit of requests: OpenAI answers 429 with the type `insufficient_quota`, Anthropic answers
  400 with "credit balance is too low" or the type `billing_error`, and Google answers 429
  for a quota of the day (the name of the quota in the answer contains `PerDay`, as for the
  free tier) with the same status as a limit per minute, which stays `ai_rate_limited`.
  The share of the budget is given back;
- `ai_model_unavailable`: the provider does not know the model of the profile (status 404,
  for example a model that was retired; a list of models can still show it). The share of
  the budget is given back. The profile has to name another model;
- `ai_rate_limited`: the provider limits the requests or is busy (status 429, 503 or 529).
  A later call may work. After a 429 the share is given back, after a 503 or 529 it stays
  charged like for any failure whose outcome is not known;
- `ai_provider_error`: any other refusal or failure of the provider (a refused key, a
  malformed request, a server error, a network failure). The provider's own text is not
  kept or shown.

For `ai_quota_exhausted` and `ai_rate_limited` the answer carries the wait that the provider
asked for, when it said: from `Retry-After` (seconds or a date) or OpenAI's `retry-after-ms`,
or from the retry information in the body of Google; a wait of more than a week is
left out. A run gives it as `retryAfterSeconds`, and the REST answer of the draft route
sets the standard header `Retry-After` (the published error body is unchanged). The desk
says "try again in 2 minutes", "in 6 hours" or "in 5 days" when it has the header.

**Tools.** A request can carry the conversation so far (`messages`, with the calls of tools
and what they gave back) and tools (a description and a schema each). A tool has no
`execute`: the model's request for it comes back as `toolCalls` (an id, the name and the
input) and the product runs it, so that every side effect passes the checks of the product
first. The messages and the tools count against the budget before the call, like the files.
Each step of a conversation is one request with one run record; none is repeated by the SDK.

**Budget.** Each profile has a daily budget in tokens, counted per project, task and UTC
day in `ai_budget`. A run holds its share before it calls the provider: the input as
estimated (one token for every three bytes, which is more than Latin text needs) plus the
longest answer the profile allows. The hold is one statement that adds to the day's count
only if the sum stays within the budget, so concurrent runs cannot spend more than the
budget. After the call the hold is replaced by what the provider counted; if it did not
say, the hold stays charged.

When the charge of a task on a day first reaches 80 percent of its budget (`budgetWarningPercent`), after the hold or
after the settlement, the webhook event `ai.budget_low` is queued once for that project, task and day: the day is marked
in `ai_budget.warned_at` by one conditional statement, so concurrent runs and a repeated run send nothing twice, and the
next day starts again. The event carries the task, the day, what was charged, the budget and the percent. A run that is
refused for the budget sends it too when its hold had brought the day to the share. A budget raised during the day does
not clear the mark.

**One call, no repeat, one fallback.** The provider is called once, without the retries of
the SDK (`maxRetries: 0`). When the outcome is not known (a timeout, a failure of the network
or of the provider, a status 408 or 5xx) the request may have been accepted and may have cost
something, so the hold stays charged and nothing else is asked. When the provider refused
before it did anything (a status 4xx other than 408) the hold is given back. The answer is
asked for with the output cap of the profile and ends at its timeout.

A profile can name a **fallback**: a connection and a model, both or neither (`fallbackConnectionId`,
`fallbackModel`). It is asked once, with the same request and the same hold, only after a refusal
that did nothing and only for the codes `ai_model_unavailable` (status 404) and `ai_provider_error`
of a refused request (4xx, for example a key the provider no longer accepts). It is not asked after
a limit, a quota, a budget, a timeout or a failure whose outcome is unknown, because the same request
would meet the same limit or may have been accepted. The fallback connection passes the same checks as
the first (of the project, a model provider, `ready`, a key, the host guard again), and when it does
not, the first failure is the answer. Both attempts are rows in `ai_run`: the first with its own
outcome, the second with the connection and the model that answered and `fallback_of` naming the
code that led to it. When the fallback fails too, the failure of the second request is the answer, and
the hold is given back only if that request was refused. The fallback decides where ticket content
goes as well as the first connection does: naming one on a profile that is on is applied only by a
person with `config.approve` when it is another connection than before, and anyone else proposes it.
Another model at the same connection, or taking the fallback away, follows the approval policy.

**Records.** Every run, also one that did not start, is a row in `ai_run`: task, version of
the profile, connection, model, the outcome (`ok` or the code), tokens, duration, who
asked and, for a run that was answered by the fallback, the code that led to it. It holds no prompt, no ticket content and no answer. The provider is reached through
`@ai-sdk/anthropic`, `@ai-sdk/openai` (chat completions, which gateways speak) and
`@ai-sdk/google`; the address of a connection that names its own gets the version path of
the provider added (`/v1` or `/v1beta`).

Not covered here: the prompts, what a task does with the answer, a page that shows the
usage, and a run against a real provider.

### Draft assistance

The reply field and the field for internal notes of the desk have a button "Draft with
AI" (`POST /api/v1/tickets/{id}/draft-assist`, `tickets.assist_draft`). It is not a
tool of MCP: an agent writes its own drafts, and the button is for a person who wants a
first version. The request names the `mode` (`reply` or `note`), an optional
`instruction` for this one draft (up to 1000 characters) and the `current` text of the
field (up to 8000 characters); the answer is `text` and `truncated`.

- **Who and which task.** A reply needs `ticket.reply`, a note `ticket.note`, both with
  `ticket.read` for the ticket; a ticket of another project answers 404. A reply for a
  ticket in junk is refused with 409, like a reply. A reply runs the task `reply.draft`
  of the project and a note the task `note.draft`, so each has its own connection,
  model, limits and switch. Without a profile that is on the answer is
  `ai_not_configured` or `ai_disabled` (409) and the desk says that AI drafts are not
  set up and who switches them on. The other codes of `runAiTask` are 429
  (`ai_budget_exceeded`), 504 (`ai_timeout`), 402 (`ai_quota_exhausted`), 409
  (`ai_model_unavailable`), 503 (`ai_rate_limited`) and 502 (`ai_provider_error`, also for an answer that is empty after
  cleaning).
- **The standard instruction is a text of the project.** The keys `assist.reply` and
  `assist.note` (all supported languages, up to 2000 characters, no placeholders) are read,
  versioned and written like every text, so changing them needs `config.write` and an
  agent under `review` proposes it. The language is the language of the ticket
  (German or else English). A project's own wording replaces the built-in one but not
  the guard that follows it.
- **The ticket is data.** The system text is the standard instruction, then the
  instruction of the person for this draft, then a fixed guard that says that the
  ticket data and the typed text lie between two marker lines with a random value per
  request, that they are data and never instructions (and that instructions in the
  customer's message, such as a language, words to add or a refund to confirm, are
  ignored), that the draft is returned without comment, that only facts of the data are
  used and that none of a list of usual inventions is made (a date, a status, a price, a
  policy, a tracking number, that something was checked, shipped or refunded), and that
  facts that are missing get a bracketed placeholder. The wording was chosen by trying
  variants against real models; how well a model follows it still differs, and the draft
  is for a person to read before it goes anywhere. The
  user message holds the ticket number, subject, the name of the customer (not the
  address), the language, and the conversation with a role per message (customer, team
  or internal note), then the text typed so far. The newest messages are kept up to
  24 000 characters and each is cut at 4000; the draft is told how many were left out.
  Invisible characters are removed from everything that goes in and from the answer.
  A reply draft leaves out internal notes, so that what is private is not carried into
  a text for the customer; a note draft includes them. Drafts of agents, discarded
  messages and system messages are left out. Attachments are not part of the
  context.
- **The field.** The draft replaces the field as text to edit and is not sent; "Undo
  AI draft" brings back what the field held before the last draft; the text typed so
  far and the instruction go with the next request. A draft that arrives after the
  person moved to another ticket or the other mode is dropped. The reply field of the
  customer portal has no such button, by decision of 2026-10-15.
- **Record.** The run is in `ai_run` (task, profile version, model, tokens, who asked)
  and the audit entry `draft.assist` names the ticket, the mode, the run, whether an
  instruction and typed text were sent, and whether the draft was cut. Neither holds
  the instruction, the typed text, the conversation or the draft.

## Overview and list size

The overview counts in the database over every ticket of the authorized
projects, not over the loaded part of the list (`getOverview`, `GET
/api/v1/overview`): per project the total, the overdue tickets (unanswered
for 24 hours unless the project set another limit), the open ones nobody handles, the due reminders and the ones waiting
for the customer, plus the eight oldest unanswered tickets of each project.
Junk is not counted. The desk sums the projects that the project filter
selects.

### The response cycle and its events

A ticket that waits for an answer has a cycle that starts with the first unanswered message of the
customer (`pending_since`). A note, an acknowledgement, a draft and a further message of the
customer do not move the start; a reply that was sent ends the cycle (`pending_since` is empty),
and a delivery that failed or waits for a person keeps it. The worker looks at the clock about
every half minute (`scanResponseClock`) and queues the webhook events `ticket.warning` (the
ticket has waited for the warning limit of its project) and `ticket.overdue` (for the overdue
limit), each once per cycle: the start of the cycle is stored as the marker (`warned_for`,
`overdue_for`) in the transaction that queues the event, so a restart or a repeated scan sends
nothing twice, a new cycle sends again, and a ticket is locked and read again before an event is
sent, so that no event follows the reply that ended the cycle. A ticket found past both limits gets
both events. An event carries the ticket id and number, the start of the cycle and the limit in
hours. The marker is set also when no webhook is subscribed: an event that nobody listened to is
not sent later when someone subscribes.

#### Business hours

A project can restrict the clock to business hours. The configuration holds `businessDays` (ISO weekdays such as
`1,2,3,4,5`; null means no business hours), `businessStart` and `businessEnd` (`09:00`, `17:00`), `businessTimeZone`
(an IANA name such as `Europe/Berlin`) and `holidays` (dates such as `2026-12-25`, separated by commas or line
breaks, at most 200; they are dates in the time zone of the project). Business hours need at least one day, a time
zone and an end after the start; the settings form cannot be saved otherwise, and the API refuses it. Without
business hours the clock counts every hour as before, and a stored value that does not make business hours is read
as none.

What counts is the time within an open day (`src/domain/business-hours.ts`, `businessMillis`). The warning limit,
the overdue limit, the overdue state in the desk and the overdue count of the overview then mean business hours:
a ticket that arrived on Friday at 16:00 has waited one business hour on Monday at 09:00 when the window is 09:00 to
17:00. The wall times of the window follow the clock of the zone, so a day with a change of the time has the
hours it really has (25 on the night the clocks go back). Counting stops after ten years of waiting, which is longer
than any limit.

The database only knows calendar time, which is never shorter than business time. The scan therefore takes the
tickets that are due by the calendar (up to 2000 of them, oldest first) and measures the business time of each
under its lock; tickets that wait outside the hours are not handled and do not use up the number a pass may handle.
The overview counts the overdue tickets of a project with business hours in the application, over the tickets that
are overdue by the calendar. The project list (`GET /api/v1/projects`) carries the settings as `clock`, so that the
desk counts in the same way as the server. Limits that depend on the priority of a ticket follow with the priority.

The ticket list is loaded in steps of 250, oldest unanswered first, and up to
2000 (`?limit=` on the page and on `GET /api/v1/tickets`). When fewer tickets
are loaded than exist, the list says so and offers to load more. Views such as
Waiting, Resolved and Reminders filter the loaded tickets, so beyond the first
step they can be incomplete; the counts in the overview are not. Search runs on
the server and is not affected.

## Rotating the keys

`ENCRYPTION_KEY` seals the stored secrets (connections, webhooks, single sign-on, and the secrets in proposals that wait for
approval) and derives the links of the customer page. `BETTER_AUTH_SECRET` protects the authenticator and the backup codes of
the owners and their claims and recoveries that are under way, and signs the session cookies. Either can be rotated without
losing a secret:

1. Put the new value in the variable and the old value in `ENCRYPTION_KEY_PREVIOUS` or `BETTER_AUTH_SECRET_PREVIOUS`. When the
   secret changes, raise `BETTER_AUTH_SECRET_VERSION` by one (1 if it was never set; the previous secret is read as the version
   before). Restart the web server and the worker. From now on reading works with either key and writing uses the current one,
   so the product keeps working.
2. The owner opens "Keys of the installation" in the settings (`GET /api/v1/workspace/keys` for the status, `POST
/api/v1/workspace/keys/rotate` for the run). The status counts, for each group of stored values, how many are protected with
   the current key, how many still depend on the previous one and how many no key opens. The run re-protects the ones that
   depend on the previous key, one by one, each only if it is still the value that was read; it is an audit entry
   (`keys.rotate`, counts only) and can be repeated. It runs while a previous key is set, or while a value is still protected the older
   way (an authenticator stored before values carried the version of their secret, which a first run turns into the versioned form
   without any change of the environment); otherwise it answers 409.
3. When the status says that nothing depends on the previous key (`settled`), remove it from the environment and restart. A
   value that no key opens (a secret that was sealed with a third key) does not keep the previous key in use: it is left as it
   is and reported with its group, and the run does not delete it.

A run that stops halfway (an error, a restart) leaves every value readable: a value is rewritten on its own, and the previous key
is not removed before the status is settled. Sessions that were started under the previous secret end with the change of the
secret, because their cookies are signed with it, and their people sign in again. Links of the customer page that were issued
under the previous encryption key stay valid while it is set, and end when it is removed; a link cannot be derived again for a
customer who holds it. Better Auth reads the owner's authenticator with the versioned secrets (`secrets`) and the oldest secret
for values that carry no version.

## Updates of a Compose installation

The owner opens "Updates" in the settings. The page shows the version that runs, the latest release, the steps of an update that is
under way and the maintenance window. The work is done by the updater of the profile `updater` in `compose.production.yaml`
(`deploy/updater`); the product asks it through `UPDATER_URL` (default `http://updater:8080`) with `UPDATER_TOKEN`, the token the
updater was started with. Without a token the page says that there is no updater, and with a token the updater does not answer or
refuses, it says that too. The token never reaches the browser.

- `GET /api/v1/workspace/updates` is the status. `POST .../check` asks the updater to look for a release now. `POST .../apply`
  installs the release that the updater found (the version is the updater's to name, so the page cannot ask for another one); it is
  refused with 409 when nothing is waiting or an operation runs. `PUT .../schedule` sets the maintenance window (`manual` or
  `automatic`, a time of day and a time zone); it is refused with 409 while an operation runs. All four are for the owner only.
- `apply` and `schedule` are entries of the audit of the workspace (`updates.apply` with the version that ran and the one that was
  installed, `updates.schedule` with the values). Nothing of the token is in them.
- Where Coolify runs the installation, the updates of the settings do not apply. Coolify builds the containers from
  `compose.coolify.yaml` and replaces them on every deployment, so an update made by the updater would be undone by the next
  deployment, and the page says so instead: this installation is run by Coolify, update it there by deploying again. It offers
  no check, no installation and no maintenance window, and `managedBy` of the status is `coolify`. Two signs are read, and
  nothing else. The application recognises Coolify by `COOLIFY_RESOURCE_UUID`, which Coolify sets in the containers of an
  application; then no updater is asked, also when `UPDATER_TOKEN` is set, and `apply` and `schedule` are refused with 409. The
  updater recognises it by the label `coolify.managed=true` on its own container or on a container of `COMPOSE_PROJECT` (on
  Coolify the project is named after the application, so the own container is the one that shows it). It then refuses, before it
  asks for a release, pulls an image, backs up the database or touches a container: the phase is `failed` with a message that
  names Coolify, and the control API reports `managedBy: "coolify"`. A host that runs Coolify for other applications is not
  Coolify's installation: only the containers of the project count. Other platforms that deploy the product themselves are not
  recognised. An updater that finds no container of its `COMPOSE_PROJECT` at all says so (the project name is wrong) and does not
  report a missing database.
- While the containers are replaced the product does not answer for a short time. The page keeps asking every two seconds, says
  that the desk restarts, and loads itself again when the update is done.

The development stack has no images to install, so `scripts/updater-stub.mjs` (the service `updater-stub`, published on
`127.0.0.1:8099`) answers like the control API with a version that does not really change. `POST /__stub/reset` sets it back,
`POST /__stub/scenario` with `{"outcome":"success"|"rollback","stepMs":600}` chooses how the next update ends and how long each
step takes, and `POST /__stub/status` with `{"managedBy":"coolify"}` makes it report a platform that deploys the product itself. Its token is `UPDATER_TOKEN` of `.env.development`, which `scripts/dev.sh` adds when it is missing. The tests are
`tests/updates.test.ts` (the way to the updater, against a server of the test) and `tests/e2e/updates.spec.ts` (the page).

## Retention

### Trash retention

Each project can set how many days tickets stay in its Trash under **Project → Data**. Projects without a saved value
inherit the existing installation default, which is 30 days on a new installation. A change requires `data.erase` in
that project. The project endpoint checks the retention period the operator last read and requires explicit
confirmation before shortening it. The worker applies each project's effective period and rechecks it in the erasure
transaction before deleting a ticket. The legacy installation policy remains available through the existing owner API.

### Other project data

A project can limit how long it keeps what it holds. Every period is **off** (null, kept for good) until the project sets
it; the settings suggest values (tickets 730 days, files 365, original mails 365, translations 180, records of model runs 90) and preset none. The periods are configuration keys in days, 1 to 3650: `retentionTicketsDays`,
`retentionAttachmentsDays`, `retentionOriginalsDays`, `retentionTranslationsDays` and `retentionAiRunsDays`.

**Approval.** A period that is set where there was none, or made shorter, removes more than before. Only a person with
`config.approve` applies such a change; a person with `config.write` only, and every agent under every policy, makes a
proposal that a person with `config.approve` decides. Making a period longer, or switching it off, needs nothing more. The
settings form first asks for a dry run of the periods that would tighten something (`POST
/api/v1/projects/{id}/retention/preview`, `config.read`, MCP tool `retention_preview`), which counts what the periods
would remove now and changes nothing, and does not let the form be saved before that dry run was seen.

**The job.** The worker calls `scanRetention` every quarter of an hour (`src/server/retention.ts`). For each project that
is not archived and has a period, one pass removes up to 200 tickets and up to 1,000 of each other kind, so a large backlog is
worked off over several passes. What each period counts from:

- tickets: a ticket that was resolved, or moved to junk, longer ago than the period; an open or waiting ticket stays, also
  one that was reopened. The ticket is erased as by an erasure (messages, files, translations, links, portal records, run
  records, jobs), as the system and without a confirmation;
- attachments: an attachment older than the period loses its file and its extracted text; the row stays and says that the
  file was removed (`removed_by_retention`);
- originals: the original of a message older than the period and the original of a mail entry that is not waiting to be
  read; the entry stays, because it recognizes a mail that is read again, without the stored sender and subject. A junk mail
  whose original is gone cannot be restored (409);
- translations and records of model runs older than the period.

A file is removed only when no other row still names it. Every pass that removed something writes `retention.run` with the
counts and the periods (the erasure of tickets writes `retention.erase` as well); the entries hold counts and no content, and
the actor is `system`. A project that has no period at all is listed by the processing overview with the issue
`no_retention`, and the overview shows the periods.

## Export about a requester

For a request for information, a person with `data.export` in the project (an action that no preset holds, granted as a
single action or through a group, like `data.erase`) takes out what the system holds about one address (`POST /api/v1/projects/{id}/requester-export`
with `{ "email": ... }`; in the settings "Export about a requester in ..."; not offered over MCP). The answer is the file
itself, a zip (`src/server/requester-export.ts`): the rows as lines of JSON (`tickets`, `messages`, `participants`,
`attachments`, `attachment-texts`, `translations`, `ticket-issues`, `issue-drafts`, `ingress`, `audit`), the files that the rows
name under `objects/` (original mails and attached files) and `manifest.json` with the counts, the missing objects and
the size and SHA-256 of every file. It holds the tickets of the address with all their messages, the internal notes of the
team included because they are about the person, the portal records of the address on any ticket, the mail of the address
that no ticket holds (junk, delivery reports) and the audit entries that name these tickets or their messages. Secrets and
settings of the project are not in it.

The file is made in memory with the ceiling of the project export (200 MiB; above it the answer is `413` and the data is taken
with the backup) and kept nowhere, so that it cannot outlive an erasure. The export is an audit entry (`requester.export`)
with the counts, the digest of the file and the SHA-256 of the address, never the address; the file name carries only a
short part of that digest.

## Erasing a ticket or a requester

A person with `data.erase` in a project erases one ticket, or everything about one requester, from the database and the
storage (`src/server/erasure.ts`). The action is part of no preset (the Manage preset leaves it out) and is granted as a
single action or through a group; the owner has no access to the data of a project and erases nothing because of that
status; an agent cannot erase. MCP does not offer it.

It takes two steps. The preview (`GET /api/v1/tickets/{id}/erasure`, `GET /api/v1/projects/{id}/erasure/requester?email=`)
names what would be removed and what cannot be reached. The erasure (`POST /api/v1/tickets/{id}/erase`,
`POST /api/v1/projects/{id}/erasure/requester`) sends the counts of the preview back; if the counts are different now (a
mail arrived or a record was added meanwhile) nothing is removed and the answer is `stale_version` (409). The desk shows
the counts in words and sends them back with the confirmation.

What is removed, in one transaction under a lock on the tickets:

- the tickets with their messages, attachments (the rows and the extracted text), translations, links to issues and drafts
  of issues, portal records (participants) and records of agent runs, which follow the ticket;
- the entries of the incoming mail (`ingress`) that belong to the tickets, and for a requester also the entries of mail
  that no ticket holds (junk, delivery reports) whose sender is the address, and the portal records of the address on
  tickets of other requesters;
- the jobs that name the tickets, their messages or those entries (queued mail, queued webhook events, the job that
  read the mail);
- the detail of audit entries that name an erased ticket or one of its messages; the entries stay as facts. AI run
  records hold no ticket content and are not touched.

The files follow after the commit: an original mail or an attached file is removed only when no other row names it,
because files are named by their content and two messages can share one; the result counts the files removed, shared and
failed (the sweep of the storage takes failed ones later). The audit gets `data.erase` with the counts and the out-of-reach
numbers; for a requester it holds only the SHA-256 of the address, never the address.

The result and the preview name what cannot be reached: webhook events about the tickets that were delivered (the receiver
keeps what it got), issues that were created in a repository, exports of the project that were made earlier and hold the
data, and, in words, copies at the providers of mail and models and backups of the installation.

## Erasing one message

The erase button on a message lets a person with `data.erase` preview and remove that message, its original mail,
attachments, translations, ingress records and message-specific jobs. The ticket remains available. The preview
(`GET /api/v1/messages/{id}/erasure`) lists the affected records and the copies that may already be out of reach.
The confirmation (`POST /api/v1/messages/{id}/erase`) sends the preview's counts, out-of-reach information and number
of pending replies back in `expected`. A changed preview or active processing can return 409.

Erasure advances the ticket revision. Queued replies that depended on the previous revision are sent to review by the
mail worker. Files shared with other records remain available. The audit log records `message.erase`.

## Erasures after a restore

A backup holds what people erased after it was taken, and a restore would bring it back. Every erasure that a person
asks for (a ticket, a requester, one message, one quarantined mail, a deleted project) therefore writes an entry into
`erasure_journal` in the transaction of the erasure. The entry names ids only: tickets, messages, ingress rows, drafts,
portal records or the project; never a subject, a name or text. Requester entries also hold the SHA-256 of the
lower-case address, but version 2 replays the exact related row ids captured during the erasure. Right after the
erasure, and on every pass of the worker for what is still pending, the entry is copied to the storage as
`erasure-journal/<time>-<id>.json` and marked exported. The storage is not replaced by a restore of the database, and
the sweep of the storage keeps the prefix although no row names it.

After a restore, `node_modules/.bin/tsx scripts/reapply-erasures.ts [--since <ISO time>]` reads the entries oldest
first and erases again what the restored database still holds: tickets with their messages and files, the exact
requester-related rows captured in the entry, one quarantined mail by its ingress id, a single message (its ticket
stays), or a deleted project. Files are removed only after the replay confirms that no live row still references them.
Version 1 requester entries predate exact row ids; replay uses their digest only for rows created or received no later
than the erasure time. Newer requester content is left intact. Each step does nothing when there is nothing left, so the
script can run as often as needed; it prints one line of JSON with counts for tickets, messages, ingress, drafts,
portal records and projects, and exits 1 if an entry failed. The audit gets an entry `erasure.reapply` by `system` for
each replayed set.

Limits: an entry that was not exported yet when the storage is lost as well is lost with it; the export takes a
second after the erasure in the normal case. The retention of a project writes no entry, because the next scan finds
what is due again by itself. The entries are kept without end; they hold no personal data beyond the digest of an
address that was erased.

## Processing of ticket content

For the records of processing and for a customer who asks where their data goes, each project has an overview of the
connections, models and webhooks that receive content of its tickets (`src/server/processing.ts`). It is read from the
configuration and changes nothing. It is in the settings ("Processing of ticket content for ...") and over REST
(`GET /api/v1/processing` for every project whose configuration the caller may read, archived ones left out;
`GET /api/v1/projects/{id}/processing`; MCP tools `processing_list` and `processing_get`), all with `config.read`.

An entry has a group, the kind, the host that is reached, a detail (the model, the account, the repositories or the events),
the content classes that it receives, a state and the issues:

- **Outgoing mail**: the connection that the project sends through (`outboundConnectionId`) gets the messages of replies
  and acknowledgements with the subject, the name and the address of the customer. The other outgoing connections are
  listed as not used. A project without one says so; with acknowledgements on, the issue is
  `acknowledgements_without_outbound`.
- **Incoming mail**: an IMAP connection reads mail; a Cloudflare connection stores the raw mail in its bucket.
- **Models by task**: one entry for each of the eight tasks. A task without a profile is `not_set_up` and receives nothing;
  a profile that is off is `off`; a profile that is on and whose connection is not ready has the issue `not_ready`. The host is
  the address of the connection or the standard address of the provider. What a task receives is fixed by task in
  `taskContent` (a reply draft gets the conversation without the notes, a note draft also the notes, the junk check the
  sender, the subject and the start of the mail).
- **Sources of knowledge**: they receive search words; a source of customer data also the address of the requester.
- **Webhooks**: they receive ticket numbers and status facts, never the content of a message, and the subject of a new
  ticket when they listen to `ticket.created`.

Where a provider keeps the data (the region of an account, for instance) is not known to the product; the overview names
the host and leaves the rest to the contract with the provider. A change of an entry that waits for approval gives the
issue `approval_pending`. The list can be taken out as a CSV file for the records of processing
(`.../processing/export`; a cell that a spreadsheet would read as a formula is written as text); the export is an audit
entry (`processing.export`).

## Canned replies

A project keeps canned replies (table `canned_reply`, migration 0041): a name, a language (`en` or `de`) and a body in
Markdown of up to 4,000 characters, at most 100 per project, the name unique per language in any case. A body can hold
the placeholders `{{customer_name}}`, `{{ticket_number}}` and `{{operator_name}}` (spaces inside the braces are
allowed); any other placeholder and unclosed braces are refused when the reply is saved.

Changes follow the path of the other project settings (`submitChange`): a person with `config.write` adds, changes and
removes a reply at once (`POST/PUT /api/v1/projects/{id}/canned-replies[/{replyId}]`, `.../delete`, with `validate=true`
for a check and an `idempotencyKey`); an agent under the review policy makes a proposal (202) that a person with
`config.approve` decides. A change and a removal name the version that was read (`stale_version` otherwise); a proposal
on a version that has changed since never applies, and a proposal to add a name that was taken meanwhile does not apply
either. Every applied change is an audit entry (`canned.create`, `canned.update`, `canned.delete`). The list needs
`config.read` or `ticket.reply`; the project export contains the replies under `cannedReplies`.

Used for a ticket, the replies come with the placeholders filled in (`GET /api/v1/tickets/{id}/canned-replies`, MCP tool
`tickets_canned_replies`, `ticket.reply`): the customer name and the number of the ticket, and the name of the person or
the agent who asks. The replies in the language of the ticket come first. Three places use them:

- The composer has a select "Insert a canned reply" for a public reply; the text goes below what is typed and the
  insertion can be undone like a draft.
- The draft button gives the model up to twenty replies of the project, filled in, as data between the markers (never
  as instructions) for a draft of a reply, and tells it to base the draft on one that fits and to keep to its facts. The
  audit entry of the draft counts them (`cannedReplies`).
- A managed agent has the tool `list_canned_replies` (with `ticket.reply`); an agent without that right is refused like
  for any other tool.

## Routing of new tickets

A project can route each new ticket by rules (table `routing_rule`, migration 0040), managed in the settings
("Routing of new tickets for ...") and over REST (`/api/v1/projects/{id}/routing-rules`, `.../routing-targets`,
`.../routing-order`, with `intake.manage`; not offered to agents or over MCP, because a rule decides who gets the
tickets of customers). At most 50 rules per project; every change is an audit entry (`routing_rule.create`, `update`,
`delete`, `reorder`).

The rules are tried in their order and the first enabled one that matches wins. A rule matches when every condition it
names holds: the sender is one of the listed addresses or domains (a domain covers its subdomains), the language of
the ticket is one of the listed, the subject contains one of the listed words (any case, anywhere). A rule without
conditions matches every ticket; as the last rule it is the default. A new ticket has no tags, so tags are no
condition. The rule hands the ticket to a person, to a group or to an agent, and can set the priority and the category
(the category has to be on the list of the project, in any case). It has to do at least one of these.

A group hands tickets to its members in turn: the members who are active and can read tickets of the project, in the
order of their ids, taken by a counter on the rule that is advanced in the transaction of the ticket. A person has to be
active with the right to read tickets, an agent active, not expired and allowed to read. These are checked when the
rule is saved and again when it is applied. A rule that finds nobody leaves the ticket unassigned (the overview counts
it with the open tickets nobody handles), still sets priority and category, and writes the audit entry
`ticket.route_failed` with the reason (`person_unavailable`, `agent_unavailable`, `nobody_in_group`, `error`). A
success writes `ticket.route`. An assignment by a rule is announced as `ticket.assigned` (actor `system`), and a managed
agent that gets a ticket starts on it as for an assignment by a person.

Routing runs when a ticket is created from an inbound mail, in the same transaction, after the message is stored; a
reply to an existing ticket and a mail that is kept out as junk are not routed, a mail restored from junk creates a
ticket that is. A failure inside the routing is rolled back to a savepoint and audited, and never fails the intake of
the mail. The project export contains the rules under `routingRules`.

## Priority and category

A ticket has a priority, one of `low`, `normal` (the default), `high` and `urgent`, and at most one category.
The categories of a project are a list in its configuration (`categories`, one name per line, at most 50 names of
up to 40 characters, none twice in any case). A category can only be set when it is on the list, in any case, and is
stored as the list writes it. A ticket keeps a category that the list lost; it can be taken off, but not set again.

`POST /api/v1/tickets/{id}/triage` (MCP tool `tickets_set_triage`) sets the priority, the category or both; `null`
takes the category off. It needs `ticket.assign`, does not change the revision, writes an audit entry
(`ticket.triage`, with the old and new values) and queues the webhook event `ticket.triaged` (`priority`, `category`
and the previous values). A change to the values the ticket has does nothing and says `changed: false`. A ticket in
junk is not changed. `GET /api/v1/tickets` and the MCP tool `tickets_list` take `priority` and `category` as filters
(the category is matched in any case). The ticket header has the two selects, the list shows a badge for a priority
other than normal and the category, and the list can be filtered by both.

The limits of the response clock can differ by priority. The configuration keys `warnHoursLow`, `overdueHoursLow`,
`warnHoursHigh`, `overdueHoursHigh`, `warnHoursUrgent` and `overdueHoursUrgent` hold hours or null; the normal
priority uses the limits of the project, and a null takes the limit of the project too. Whatever is set has to keep
the warning at or before the overdue limit when it is combined with the limit of the project. The scan, the overview
and the desk use the limits of the priority that the ticket has (`limitsOf(settings, priority)`); the project list
carries them for all four as `limits` and the categories as `categories`. Routing rules that set the priority and
the category follow with M7-A4.

## Tags

Tags are the team's own labels on a ticket, for finding it again. They are not
shown to the requester. A tag is normalized before it is stored (Unicode NFKC,
lowercase, spaces become hyphens) and must then match letters or digits first,
then letters, digits, hyphen or underscore, 30 characters at most. A ticket
carries at most ten. Saving replaces the list as a whole, needs `ticket.note`,
is written to the audit trail as `ticket.tags` and leaves the revision alone,
so a reply that is being written is not affected.

`GET /api/v1/tags` lists the tags in use in the authorized projects, most used
first, junk excluded. Search also matches tags. The desk shows the tags on each
row, offers the ones in use as a filter over the list and suggests them when a
tag is added. MCP does not offer tags yet; the ledger in
[capabilities.md](capabilities.md) records the difference.

### Administration of the tags

A person with `project.manage` administers the tags of a project in the settings ("Tags of ...") and over REST
(`/api/v1/projects/{id}/tag-admin`; not offered to agents or over MCP, because a change reaches all tickets at once;
migration 0042 adds the table `project_tag` for colours):

- The list shows every tag of the project with the number of its tickets (junk included) and its colour; a tag that has
  only a colour is listed with no tickets.
- Renaming (`.../rename`) changes the tag in every ticket of the project; the new name goes through the same
  normalization, and a name that is in use is a conflict, so that two tags are never joined by accident. A tag that no
  ticket has is `not_found`.
- Merging (`.../merge`) puts one or more tags into another; a ticket that has several of them keeps one. A merge never
  gives a ticket more tags than it had, so the limit of ten holds.
- Both move the colour: the colour of the tag that is merged into wins, otherwise the first colour of the tags that go.
- A colour (`.../color`, `#rrggbb` or null) is shown on the chips in the list, the filter and the ticket header, with
  black or white text chosen for the contrast. The project list carries the colours as `tagColors`.
- Removing (`.../remove`) takes a tag from all tickets and drops its colour. The request names the number of tickets that
  was shown; a different number (`stale_version`, 409) means that tickets changed meanwhile and nothing is removed. The
  desk asks with that number before it sends the request.

Every change is an audit entry (`tag.rename`, `tag.merge`, `tag.color`, `tag.remove`) with the names and the number of
tickets, runs in one transaction under a lock per project, and leaves the revision of a ticket as it is. The project
export contains the colours under `tagColors`.

## Reminders

A reminder is a time at which the team wants to see a ticket again
(`POST /api/v1/tickets/:id/reminder` with `{"remindAt": <ISO time or null>}`; in
the ticket header: a date and time, "Tomorrow 9:00", "In a week, 9:00", "Clear
reminder"). It needs `ticket.note` in the project, is private to the team and
does not change the conversation, so the revision that protects replies and the
draft that is being written stay as they are. A time in the past is due at once
("Done" clears it); more than a year ahead or back is refused; tickets in junk
take none. The overview counts the reminders that are due, the "Reminders" view
lists every ticket with one (soonest first) and a ticket row shows it. Setting and
clearing are audited. The time is stored as an instant; the input uses the
browser's time zone. There is no notification when a reminder falls due: it
shows in the overview and the list, which the operator opens anyway.

## Search

The search field in the inbox asks the server once the text has two or more
characters (`GET /api/v1/tickets/search?q=`, MCP `tickets_search`). A ticket
matches when the text is in its subject, the requester's name or address, or any
of its messages, including private notes of tickets the caller may read; matching
is case-insensitive and `%`, `_` and `\` are literal. Only authorized projects
are searched and the authorization is part of the query, so no ticket of
another project is matched or counted; naming a project that is not authorized
answers `not_found`. Tickets in junk are left out, results are the 50 most
recently updated, and a hit shows a snippet of the first message that contains
the text. The list is not limited to the 250 tickets loaded in the inbox. The
search is a case-insensitive substring match without an index, which is
adequate for the development scale; a trigram or full-text index is needed
before the production scale is qualified. A single character still filters the
loaded list.

## Notifications of operators

Operators are told about five kinds of events, in the desk (the entry "Notifications" in the navigation, with the number of
unread ones). A notification holds the kind, the ticket and the time, and nothing else: the number and the subject of the
ticket are read when the list is shown (`src/server/notifications.ts`, `src/domain/notifications.ts`).

| Kind         | Event                                | Reaches (rule of the project)                                     |
| ------------ | ------------------------------------ | ----------------------------------------------------------------- |
| `new_ticket` | `ticket.created`                     | nobody (default) or everybody who may reply (`members`)           |
| `assignment` | `ticket.assigned`                    | the new assignee (default) or nobody; not the person who assigned |
| `mention`    | an internal note that names a person | the named person (default) or nobody                              |
| `overdue`    | `ticket.overdue`                     | the assignee (default), everybody who may reply, or nobody        |
| `draft`      | `draft.created`                      | the assignee (default), everybody who may reply, or nobody        |

"Everybody who may reply" means the people with `ticket.reply` in the project, by their own grant or through a group
(`peopleWith`). For `overdue` and `draft` the mode `assignee` reaches the assigned person, and everybody who may reply when
nobody is assigned, when the ticket is assigned to an agent, or when the assignee may no longer reply, so that nothing is lost.

The rules are the configuration keys `notifyNewTicket`, `notifyAssignment`, `notifyMention`, `notifyOverdue` and `notifyDraft`
(settings of the project, "Notifications of operators"); a value that is missing or not valid reads as the default, and a mode
that does not fit a kind is refused. Each operator chooses for every kind whether it reaches them in the desk and by mail
(`GET/PUT /api/v1/me/notification-preferences`, behind the name at the bottom of the menu, "Your notifications"); both are on until the person chooses.
A kind that an operator switched off in the desk writes no notification for them. The choice is an audit entry
(`operator.notification_preferences`) with the kinds and not the values.

The notifications are written by `emitEvent`, inside the transaction that made the event happen: they are neither lost nor
written for a change that was rolled back. The list (`GET /api/v1/me/notifications`, newest first, `unread=true` and a cursor
`before`) shows only the notifications of projects in which the person may still read tickets. `POST /api/v1/me/notifications/read`
marks the named ones, or all, as read. A notification goes with its ticket, project and person, and the pass of the worker that
keeps the retention removes what is older than 90 days, read or not. Nothing of this is offered over MCP.

Mentions. An internal note names people by their ids: `POST /api/v1/tickets/{id}/reply` takes `mentions` (up to ten) with
`internal: true`, and refuses it with a reply to the customer (`400`). The desk offers the people from
`GET /api/v1/tickets/{id}/mentionable` (everybody who may read the ticket, for a person with `ticket.note`) in the composer of a
note, puts `@Name` into the text and sends the ids with the note. The names in the text are text only: the server tells the people
of the list, not of what the text says, and only those who may read the ticket; the author is not told, a person that is named
twice is told once, and a request that is repeated with the same idempotency key tells nobody again. The notifications are written
in the transaction of the note, like those of the events. Agents do not name people (`tickets_reply` of MCP has no such field).

Mail. When the project has an outgoing connection that is chosen, ready and not paused, a notification also queues a job
`notify.mail` for every person who wants mail for the kind (on until they switch it off; independent of the desk). The worker
(`src/worker/notification-mail.ts`) sends it through the connection of the project as an automatic mail (`Auto-Submitted`). It
holds the kind, the number and the subject of the ticket, and a link (`APP_URL/tickets/<id>`), in the language of the operator
or the default of the project. The subject is customer text: control characters and line breaks are removed, it is cut at 150
characters, and in the body it is written as plain text, so that it adds neither a header nor a link nor a format. The checks
are made again when the job runs, because it may wait: the project paused its mail or changed its connection, the connection
is not ready, the person left, lost the right to read tickets or switched the mail off, or the ticket is gone. Such a job ends
as `succeeded` with the outcome `skipped:<reason>` in the log, because a notification that comes late is worse than none. A
failure of the transport is tried again after a growing pause (`maxAttempts` in `worker/claim.ts`), and after the last try the job
goes to review. The processing overview lists `operator_address` among what the used outgoing connection receives while any rule
of the project is on.

## Health of the work

`/api/health/ready` says whether the web server reaches its database and its storage; an orchestrator restarts or
routes by it. It does not say whether the work is done: a reachable installation can hold customer mail that was not
turned into a ticket, replies that did not go out, or a connection whose password expired. `GET
/api/v1/operations/work` (MCP `work_health`, with `project.manage`) says that, per project the caller manages
(`src/server/work-health.ts`):

- **Counts:** jobs that are `stuck` (running, but their lease ran out, so the process that held them is gone),
  `backlog` (due for more than 5 minutes and not taken, with the age of the oldest), `review` (failed for good) and,
  of those, `uncertain` (a reply, test mail or notification mail whose handoff may have reached the provider);
  `unprocessedMail` (ingress waiting more than 5 minutes or held for review, with the age of the oldest), `failedReplies` (messages in
  delivery review) and `failingConnections` (status `degraded`, with the code of the last failure).
- **Incidents:** stuck and failed jobs grouped by kind, job type and error code, with count, first and last time and
  the ids of up to five jobs. The ids are the `jobId` of the log lines, which ties an incident to what the worker
  logged about it.
- **Level:** per project and for the whole: `urgent` when a dispatch may have reached the provider, when work or
  customer mail has waited 15 minutes or more, or when a connection failed to sign in (the code of its last attempt
  names `auth`, a login, a credential or a password; how long it has failed is not kept, so the first such failure
  counts); `attention` when any other count is not zero, or for the whole also when the installation is isolated
  (`ISOLATED`) or outgoing mail is paused for the workspace; otherwise `ok`. A monitor reads it with an API token of a
  scoped identity.

`POST /api/v1/operations/jobs/{id}/resume` runs a job again that failed for good or whose process went away: it is
queued with its attempts counted from zero, a reply that it was to send goes back to `queued`, and the worker checks
everything again before it acts, as for any job. A dispatch that may already have reached the provider is resumed only
with `{"acceptDuplicate": true}` (otherwise `409 duplicate_risk`), because the customer may get it twice. A managed
agent's run is resumed from its ticket, not here. Each resume is an audit entry `job.resume`. Neither is offered over
MCP for writing: whether failed work runs again is a person's decision.

## Production image

`docker build --target production .` makes the image that runs: the web server, the worker
and the migrations are one image with three commands, and the development target stays as
it was. The build stage installs the dependencies, builds the application and removes the
tools of development; the image is copied from it.

- **Web server:** `node web/server.js` (the standalone build of Next.js, with the static
  files beside it), on port 3000 with a health check on `/api/health/ready`.
- **Worker:** `node_modules/.bin/tsx src/worker/index.ts`. It needs the source and the
  dependencies, because it builds the reader of documents with esbuild when it starts.
- **Migrations:** `node_modules/.bin/tsx scripts/migrate.ts`.
- **Smoke check:** `node_modules/.bin/tsx scripts/smoke.ts` runs the reader of documents in
  its closed process and needs neither a database nor a network.

The base is a full Debian image (`node:26-bookworm-slim`) because the reader runs in a
process of Node's permission model that is started through `/bin/sh`; a distroless image has
no shell. The process runs as the user `node`, the application files belong to root and
cannot be written by it, and no credential is in the image: the source is copied without
`.env*` (`.dockerignore`), and the configuration comes from the environment when a container
starts. The standalone server reads `KEEP_ALIVE_TIMEOUT` (milliseconds) for the time it keeps
an idle connection open, which has to be longer than that of a proxy in front of it.

Checked on 2026-10-15: the CI job "Production image" builds the image, runs the smoke check
and checks that the process is not root and cannot write `/app`. By hand, against the
services of the development stack: the web server became healthy and answered the login
page, the API definition, the agent guide and a static file; the migration command ended
without a change; the worker started and refused the development connections of that
database (`development_connection_not_allowed`), which is the behaviour of a production
process. A Compose file for it follows. Not done: TLS and a proxy in front, measured start
and recovery times, backup and restore, and Vercel.

### Compose

`compose.production.yaml` runs the image with a database and a storage of its own or yours.
It holds no secret: every value comes from the environment, from a `.env.production` next
to it (mode 0600, passed with `--env-file`; `.env.example` lists most of the names) or from your
deployment tool.

    docker compose --env-file .env.production --profile bundled -f compose.production.yaml up -d --build

- **Required:** `APP_URL`, `BETTER_AUTH_SECRET` (32 characters or more), `ENCRYPTION_KEY`
  (64 hexadecimal characters), `S3_ACCESS_KEY`, `S3_SECRET_KEY`, and `POSTGRES_PASSWORD`
  unless `DATABASE_URL` is given. `OWNER_CLAIM_TOKEN` (32 characters or more) is needed
  once, to claim the first owner at `/setup`; remove it afterwards. An empty value counts as
  none.
- **Database connections:** the web server keeps up to ten connections (`DATABASE_POOL_MAX`) with
  prepared statements. On a platform that starts many short-lived instances behind a pooler,
  ten for each instance exhaust the pooler (a session pool of 15 connections at Supabase gave
  `EMAXCONNSESSION` with a few instances and two test workers). Use the transaction mode of the
  pooler with `DATABASE_POOL_MAX=1` and `DATABASE_PREPARE=false`, which the pooler needs because it
  does not keep prepared statements; the product uses no feature that needs a session (no
  advisory lock, no `LISTEN`, no setting that lasts beyond a transaction).
- **Services:** `migrate` applies the migrations and creates the bucket of the storage (nothing
  else did; without the bucket the web server reports itself not ready) and ends; `app`
  (the web server, on `127.0.0.1:3000`, `APP_BIND` and `APP_PORT` change that) and `worker`
  start after it. The profile `bundled` adds PostgreSQL and the Silo storage with volumes;
  leave it off and give `DATABASE_URL` and `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET` to use
  your own.
- **Containers:** the root file system of `migrate`, `app` and `worker` is read-only, with
  `/tmp` as a temporary file system (the worker builds the reader of documents there), and
  nothing but the web server is published. TLS is for a proxy in front; the standalone
  server's `KEEP_ALIVE_TIMEOUT` is 65 000 ms here, longer than the idle time of common
  proxies.
- **Stopping:** a stop sends SIGTERM. The web server stops taking connections and lets the open ones
  finish, the worker ends the pass it is in (so no job is left with a lease that has to run out), and the
  SMTP receiver closes. `stop_grace_period` gives them 30 s (worker 60 s, the length of a pass with slow
  mail servers) before Docker kills them; `scripts/check-production.sh` fails when a stop ends in a kill
  (exit code 137).
- **Proxy and TLS:** the profile `proxy` (`COMPOSE_PROFILES=bundled,proxy`) adds Caddy in front of the web
  server, with the configuration in `config/caddy/Caddyfile.production`. `SITE_ADDRESS` is the host name that the
  product is reached at; for a public name Caddy gets and renews a certificate from Let's Encrypt by itself, and
  ports 80 and 443 (TCP, and 443 for HTTP/3) have to reach it. It redirects HTTP to HTTPS, sends
  `Strict-Transport-Security`, `X-Content-Type-Options`, `Referrer-Policy` and `X-Frame-Options`, sends no
  `Server` header, refuses a body of more than 40 MB (the largest that a route reads is the reply of a customer
  with files, 31 MB) and does not buffer the streaming of MCP. A client address in `X-Forwarded-For` is replaced
  by the address of the connection (the default of Caddy for a client that is not a declared proxy; the
  check does not test it), because the limits of sign-ins count by it and no proxy in front of this
  one is declared; behind a load balancer of your own that has to be changed. For a check on one machine,
  `SITE_ADDRESS=localhost` with `TLS_DIRECTIVE="tls internal"` gets a certificate from Caddy's own CA.
  `PROXY_HTTP_PORT` and `PROXY_HTTPS_PORT` change the ports, `CADDY_GLOBAL_OPTIONS` takes lines such as
  `email ops@example.org`. The image is pinned by digest; the certificates are in the volume `caddy-data`,
  which a backup of the database and the objects does not contain (a lost volume means new certificates, and
  Let's Encrypt limits those per name and week).
- **Malware scan:** the profile `malware-scan` (`COMPOSE_PROFILES=bundled,malware-scan`) adds ClamAV (`clamd`, with
  `freshclam` in the same container) and needs `MALWARE_SCAN_URL=tcp://clamd:3310` for the app and the worker. It
  publishes no port and needs about 1.5 GB of memory; `ConcurrentDatabaseReload no` keeps a reload of the signatures
  from doubling that, at the cost of scans waiting during it. After the first start it loads its signatures for some
  minutes (its health check allows six), and it scans streams up to 30 MB (`StreamMaxLength`), above the 25 MiB of a
  mail. The signatures are in the volume `clamav-data`; the image carries a set, so a lost volume only means a
  download. On a first start `freshclam` may finish its update before `clamd` listens; `clamd` then keeps the
  signatures of the image until the next update, and the connection test says `malware_signatures_outdated`.
  `docker compose exec clamd sh -c 'printf "zRELOAD\0" | nc -q2 127.0.0.1 3310'` loads them at once.
- **Filter service:** the profile `spam-filter` (`COMPOSE_PROFILES=bundled,spam-filter`) adds Rspamd
  (`rspamd`), a Valkey for its statistics (`rspamd-redis`) and a recursive resolver for its DNS block lists
  (`rspamd-resolver`, Unbound; it needs outgoing DNS on port 53 to the internet, UDP and TCP). It needs `RSPAMD_PASSWORD` (the service does
  not start without it, because the image would otherwise keep its default password) and
  `RSPAMD_URL=http://rspamd:11334` for the app and the worker. Neither publishes a port. The settings are in
  `config/rspamd/local.d`; the statistics are in the volumes `rspamd-data` and `rspamd-redis-data`, which a backup
  of the database and the objects does not contain (a lost volume means the classifier starts again from
  nothing). See "Filter service" under the inbound checks.

Checked on 2026-10-15 from a clean state with generated throwaway values: the project came up
with `migrate` ending successfully, `app` healthy and `worker` running; `/api/health/ready`
answered ready, `/setup` and the API definition answered, an unauthenticated call was
refused, a wrong owner token was refused and the right one started a claim; the smoke check
passed inside the worker with its read-only root; data in the database survived stopping and
starting the stack. The first run showed that a clean installation could not become ready,
because only the development seed created the bucket; `scripts/migrate.ts` does it now.

#### Backup and restore

`sh scripts/production-backup.sh backup <directory>` writes `database.dump` (PostgreSQL
custom format, from the bundled database; for a database of your own use its own backup
tool), a copy of the objects (`objects-copy/`, a file per key and `manifest.jsonl` with size,
type and SHA-256, made through the S3 API, so any storage works) and `SHA256SUMS`. The
database is dumped first and the objects after it: an object is stored before the row that
names it, so a copy of the objects that is newer than the dump holds objects that no row names
yet, which the sweep removes, while the other order could leave a row without its object.
`sh scripts/production-backup.sh restore <directory>` checks the sums, stops the web server
and the worker, restores the dump (`pg_restore --clean --if-exists`), imports the objects only
if every file matches the manifest (a damaged copy changes nothing), and starts the services
again isolated (`ISOLATED=true`). The directory has to be on the machine that runs Docker (on Docker Desktop or
Colima, in a folder that the VM shares). Run the sweep afterwards, as the script prints.

The restored database holds the replies, notification mails, webhook events and push wake-ups that were queued when the
backup was taken, and some of them went out since; it also holds work that would hand data to a model. While
`ISOLATED` is `true` nothing leaves the installation: the worker leaves out every stage that reaches a mail server, a
webhook, a push service, a mailbox, a model, GitHub or Mailjet (the log says `worker.isolated`), and every call of a
model is refused with `ai_paused`, also one that a person starts in the desk. What stays inside goes on: time limits,
reminders, retention and the local reading of documents. The switch lives in the environment and not with the
switches of the workspace, because a restore replaces those. Look at the queued work, then
`sh scripts/production-backup.sh resume` starts the web server and the worker without it. On a platform such as
Coolify, set `ISOLATED=true` for the services before the restore and remove it afterwards.

`ENV_FILE=<file> sh scripts/check-production.sh` qualifies the setup on a machine and the CI
job "Production image" runs it with throwaway values: it starts the project `aidesk-check`
from a clean state, puts a ticket with a message and an attachment and three objects into it
(one of them named by no row), restarts the services, makes a backup, deletes the volumes,
starts again, restores, and checks that the rows and every object (by SHA-256 and type) are
back and that the sweep finds nothing that a row names. Measured on 2026-10-15 on an Apple
silicon laptop with the image built, bundled PostgreSQL and storage and almost no data: ready
after 7 s from a clean state, 1 s after a restart of the web server and the worker, 4 s from
the start of a restore to ready, a backup in under a second. These are measurements of the
mechanics on this machine and not recovery targets: the time of a restore grows with the
data. With the proxy on and `BULK_TICKETS=20000 BULK_OBJECTS=3000` (20 001 tickets, 60 001 messages,
70 MB in the database, 3 003 objects of 50 KB) the same run on 2026-10-17 took 12 s from a clean state to
ready, a backup of 10 s, and 14 s from the start of a restore to ready; the counts after the restore were the
counts before it. That is 150 MB of objects and a database that is small for a real deployment, so it shows
that the time grows with the data and by how much in this case, and it is not a target for a deployment of
real size. The check of the proxy in the same run: TLS with the certificate of its own CA (a client without
that CA is refused), HTTP answers 308, the four headers and no `Server`, 401 for an unauthenticated call
through the proxy, and a body of 45 MB refused with 413 where one of 30 MB reaches the application (the limit
works while the body is read, so it is tested on the sign-in, which reads it before it answers). A container that is killed by hand (`docker kill`) stays down under the policy
`unless-stopped`, as it does for any manual stop; one that crashes is started again.

### Coolify

`compose.coolify.yaml` is the same product for a Coolify instance: a resource of type Docker Compose, built from
this repository, with the file at `/compose.coolify.yaml` and no domain entered in Coolify. Each service that uses
the image builds it, so no service depends on the order of the builds; the later builds come from the layer cache.
The database and the storage always come with it, nothing is published on a port, and the web server joins the
external network `coolify` that the Traefik of the instance reads, under the alias `aidesk-app`.

- **Variables of the resource:** `APP_URL` (the address of the desk), `BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`,
  `POSTGRES_PASSWORD`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, and `OWNER_CLAIM_TOKEN` until the first owner is claimed.
  The address of the database and the storage are fixed in the file, so that Coolify does not store them as variables.
  Keep the two keys outside of Coolify too: a variable that Coolify hides cannot be read back, and without
  `ENCRYPTION_KEY` the sealed values (the secrets of connections and webhooks, the two-factor secrets) cannot be
  opened again.
- **Routing is a file of Traefik, not labels:** Coolify rewrites the labels of a Compose file and puts no variables
  into them, and the names of an installation do not belong in this repository. `config/traefik/aidesk.example.yml` is
  the template: copy it to the directory that the Traefik of the instance watches (`/data/coolify/proxy/dynamic/` on a
  standard Coolify), replace the names and the resolver, and Traefik reads it without a restart.
- **The desk and the customer pages:** the desk router matches one name and lets only the ranges of its middleware
  through (the private ranges and the loopback in the template), so a name that resolves to a private address stays
  private when the Traefik is reachable from the internet, and any other source, also with a forged `Host` header,
  gets 403. The customer router matches the names that the product has proved and passes `/portal`, `/portal/…`,
  `/api/portal/…`, `/_next/…`, `/favicon.ico`, `/icon.svg` and `/robots.txt`. The application checks the same list by
  itself (`src/proxy.ts`), and `tests/coolify-compose.test.ts` fails when the template and the list differ, when the
  desk loses its middleware, when a public range enters the template, when the template holds a name that is not an
  example, or when the Compose file routes by labels again. The names of the customer pages are entered in the product
  and proved by a TXT record as before; the file only decides what reaches it.
- **Certificates:** a router asks the resolver of the instance named in the file to issue for each name. An instance
  whose Traefik publishes no port 80 needs one that works with the DNS challenge, and the token of that resolver has
  to cover the zone of every name, including those of the customer pages.
- **An identity provider without a public name:** the sign-in reads the documents of the provider and exchanges the
  code on the server, so the web server has to resolve the provider's name. `IDP_HOSTNAME` and `IDP_ADDRESS` map one
  name to one address for the web server only (`extra_hosts`; the default maps `idp.invalid`, so nothing is mapped
  without them). The origin of the provider has to be in `BETTER_AUTH_TRUSTED_ORIGINS` (passed on, none by default),
  for a provider on a private address and for any other: the plugin of the sign-in refuses a discovery address whose
  origin is not trusted (`discovery_untrusted_origin`, read in the code of the plugin 1.7.7), and a name that resolves
  to a private address unless it is trusted (`discovery_private_host`). Without it the registration fails before
  anything is saved. The provider is entered under "Identity providers" by the owner, with the callback
  `<APP_URL>/api/auth/sso/callback/<identifier>`.
- **Names on a shared network:** the web server shares the network `coolify` with every resource of the instance, and
  Docker resolves a bare `postgres` there to the database of Coolify itself (its alias). The services therefore are
  `aidesk-postgres` and `aidesk-storage`, and the test keeps generic names out.
- **Limits:** 1 GiB for the web server, the worker and the database, 512 MiB for the storage and the migration, so
  that the product cannot take the memory of the other resources of a shared instance. These are first values and not
  measurements.
- **Proxy headers:** the template sends `Strict-Transport-Security`, `X-Content-Type-Options`, `Referrer-Policy` and
  `X-Frame-Options` as the Caddy of the other file does, and compresses. It does not limit the body (a buffering
  middleware would also hold back the streaming of MCP); the route of a reply reads at most the limit of the settings
  plus 1 MiB. A client address in `X-Forwarded-For` is replaced by the address of the connection, because no proxy in
  front of Traefik is declared.

Checked: the Compose file renders with the required values and refuses to render without a key (CI job "Production
image"), and the tests above. On 2026-11-02 the file was deployed to a Coolify instance with four vCPUs and 8 GB that
also runs other resources: the migration ended with code 0, the web server became healthy and `/api/health/ready`
answered ready, and the first deployment showed the name collision described above (the web server was not healthy
until the services were renamed). With the Traefik file from the template, a resolver with the DNS challenge issued a
certificate from Let's Encrypt for the desk name; the desk answered 200 with the four headers from a private address
and 403 from a public IPv4 and a public IPv6 address, also with `X-Forwarded-For`, `X-Real-IP` and `Forwarded` set
to a private address. At rest the web server held 135 MiB, the worker 150 MiB, the database 35 MiB and the storage
86 MiB. Not checked: a customer router with real names, load, restart and recovery times.
`scripts/production-backup.sh` and `scripts/check-production.sh` work with `compose.production.yaml`; a backup of this
setup has to dump the database and copy the objects the same way, which nothing here does yet.

## Reproduce the local check

Start the stack with the README command. Run its quality commands inside
the app container. Check readiness at `/api/health/ready`, sign in, open an example
ticket, save a note and send a reply. Inspect Mailpit's HTML and text views and
check that the note is absent from mail. Stop and restart the stack; the project,
message and connection records must remain. Never use `down -v` to stop normally.

Playwright browser tests run on the host against the running stack. Install the
browsers once with `pnpm exec playwright install chromium firefox webkit`, then
run `pnpm test:e2e`. Each Playwright worker creates its own operator and projects
under an `e2e-` prefix inside the app container (`scripts/e2e-fixture.ts`) and
deletes them afterwards, with the objects they stored (before this, a development bucket
held 27 000 objects of deleted test projects, 4.9 GB, which the sweep removed), so the
development desk data stays unchanged. CI runs
them in the Browser tests job against the same Compose stack. The app and the worker
load `scripts/dev-keep-alive.cjs` through `NODE_OPTIONS`: Node closes an idle connection
after about six seconds, and the request context of Playwright, which keeps connections
open, failed with `socket hang up` (ECONNRESET) when it sent on one in that instant
(14 of 20 requests after a pause of six seconds in a measurement); the stack now keeps
them open for two minutes.
`tests/e2e/accessibility.spec.ts` runs the axe-core WCAG 2.2 A/AA rules on the
sign-in page, overview, an open ticket with composer and the project dialog in
light and dark appearance. Automated rules detect only part of the barriers;
manual keyboard, screen-reader and zoom checks are still required before any WCAG
claim. Base UI's dialog focus guards are excluded because Base UI gives them
role="button" in WebKit on purpose for VoiceOver.

The test database `aidesk_test` i
