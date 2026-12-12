# Spam and malware measures per inbound channel: proposal

Proposal of 2026-12-12 at the request of the product owner. Status: draft, not accepted. It gives every inbound
connection the spam measures that fit the way its mail arrives: checks of sender authentication built into aidesk
(SPF, DKIM, DMARC, ARC), trust in the verdict of an upstream system, optional external filter services, of which
Rspamd is the first, and an optional malware scan with ClamAV in the inbound queue.

## Baseline on 2026-12-12

Mail reaches a project through an inbound connection of one of four kinds (`src/domain/connections.ts`):

| Kind         | How the mail arrives                                                               | What aidesk knows about the delivery                                                             |
| ------------ | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `imap`       | aidesk polls a mailbox (`imap.ts`)                                                 | nothing of the SMTP delivery; the provider has filtered and may have changed the message         |
| `cloudflare` | the Email Worker (`cloudflare/mail-ingest`) stores the raw message and hands it on | what Cloudflare wrote into the headers                                                           |
| `push`       | a system of the customer posts the raw message over HTTP (`inbound-push.ts`)       | the source address of the HTTP request, which is not the sending mail server                     |
| `smtp`       | aidesk's own SMTP receiver (`inbound-smtp.ts`)                                     | connecting IP, HELO name, envelope sender and recipients, TLS; today only the envelope is stored |

Inbound processing (`inbound.ts`) decides per project whether a new mail is junk: sender lists, header rules with the
project setting `junkSensitivity` (`off`, `standard`, `strict`, which trust `X-Spam-*` headers and, on `strict`, keep
out bulk mail), then the optional AI classifier (`intake.junk`). Junk gets no ticket, no acknowledgement and no AI
work; a person can restore or erase it.

Nothing checks sender authentication or reputation, and the measures do not depend on the channel, although what can
be checked, and which headers can be trusted, differs completely between the four kinds.

## What spam does today

The provider filters IMAP mail before aidesk polls, so little arrives there. The Cloudflare path, `push` and `smtp`
carry no `X-Spam-*` verdict, so the header rules never fire there; without an AI classifier every spam mail that
starts a thread becomes a ticket. Then it sends an acknowledgement to a forged or harvested address when the project
acknowledges (backscatter, which damages the reputation of the outgoing connection and the sending domain), notifies
the operators, runs paid AI work, and stores content and attachments of third parties until retention removes them.

## Principle: the channel checks, the project decides

- The **inbound connection** owns the checks, because only the channel knows what can be checked and whom to trust.
- Every check produces a **verdict** in one form: `source`, `verdict` (`pass`, `neutral`, `suspect`, `spam`,
  `reject`), an optional `score` and `reasons`. The worst verdict counts.
- The **connection** maps the verdict to an action: `suspect` keeps the mail in the inbox without an acknowledgement;
  `spam` sends a mail that would start a ticket to Junk, while a reply to an existing ticket stays there, marked;
  `reject` sends any mail to Junk or, on the `smtp` channel only, refuses it during the SMTP session.
- The **project** keeps what does not depend on the channel: the sender lists (an allowed sender is never junk, a
  blocked sender always), the AI classifier as the last stage, and the rule that a mail with any verdict worse than
  `pass` or `neutral` is not acknowledged.

Order: sender lists, then the checks of the connection, then the AI classifier for what is still undecided. A mail
that a check already sent to Junk costs no model call.

## Measure 1: authentication built into aidesk

aidesk checks SPF, DKIM, DMARC and ARC itself with [`mailauth`](https://github.com/postalsys/mailauth) (MIT, from the
author of `imapflow` and `mailparser`, which aidesk already uses). No extra service is needed.

Per connection, each of the four checks is set to `off`, `record` (store and show the result, change nothing) or
`enforce`:

- **SPF** needs the IP that delivered the mail. On `smtp` it is the connecting IP, with HELO and envelope sender; the
  receiver has to store all three in `origin`. On `cloudflare` it comes from the `Received` header that Cloudflare
  wrote. On `imap` and `push` the delivering IP is usually unknown, so SPF is not offered there unless a trusted
  `Received` hop is configured.
- **DKIM** only needs the message and works on every channel, as long as nobody changed it on the way. A provider that
  rewrites links or tags the subject (Microsoft Defender Safe Links, for example) breaks the signature; on `imap` the
  setting therefore warns and defaults to `record`.
- **DMARC** combines both with the alignment of the `From` domain. `enforce` follows the policy the sender's domain
  publishes: `p=reject` becomes `reject`, `p=quarantine` becomes `spam`, `p=none` stays `neutral`. A setting may
  lower that, never raise it.
- **ARC** lets a mail through whose DMARC failed only because a trusted forwarder (a mailing list, a forwarding
  mailbox) changed it, when the forwarder's ARC seal is valid and its domain is on the connection's list of trusted
  forwarders.

## Measure 2: trusting an upstream verdict

Where somebody else already checked, aidesk can take over the result instead of checking again. Per connection:

- **Trusted `authserv-id`**: the `Authentication-Results` headers that carry this id (for example the provider's mail
  host on `imap`, or Cloudflare on the worker) are read as aidesk's own SPF, DKIM and DMARC results. Headers with any
  other id are ignored, because a sender can write them too.
- **Spam headers**: the `X-Spam-*` rules of today, moved from the project to the connection. Only a connection whose
  upstream is known to set them should have them on.

A production mail through the Email Worker (checked on 2026-12-12, header names and hosts only) carries one
`Authentication-Results` header from `mx.cloudflare.net` with `dkim`, `dmarc`, `spf` and `arc`, a complete ARC set
(`i=1`), `Received-SPF`, `X-CF-SpamH-Score` and a topmost `Received: from <host> (<ip>) by cloudflare-email.net`.
Cloudflare's results can therefore be taken over (`source: upstream`, `authservIds: [mx.cloudflare.net]`), and the IP
in that `Received` header is available for an own SPF check. The scale of `X-CF-SpamH-Score` is not documented; it is
only recorded until its meaning is known.

## Measure 3: external filter services

A filter service judges content and reputation: block lists for IPs and URLs, known spam patterns, a classifier that
learns. aidesk talks to it through one interface with three adapters:

| Adapter        | Protocol                                                                                                           | Notes                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `rspamd`       | HTTP JSON (`/checkv2`, `/learnspam`, `/learnham`)                                                                  | first adapter; delivered as an optional Compose service |
| `spamassassin` | the `spamd` protocol over TCP (`CHECK`, `TELL` for learning)                                                       | for instances that already run it                       |
| `http`         | a documented JSON contract: aidesk posts the raw message with its metadata and receives verdict, score and reasons | for any other service, open or commercial               |

Filter services are configured for the whole instance by an administrator (address, credential, timeout), because
they are infrastructure. An inbound connection picks one of them, or none, and sets the score thresholds for
`suspect`, `spam` and `reject` as a preset (`lenient`, `standard`, `strict`) or, for administrators, as numbers.

aidesk hands the service what the channel knows: the delivering IP and HELO on `smtp`, the IP from the trusted
`Received` hop elsewhere, and the result of measure 1, so the service does not repeat it.

**Learning**: moving a ticket to Junk reports its original as spam, restoring a mail reports it as not spam, to the
service of the connection that received it, with the project as the user so that the statistics stay per project.
Learning runs as a job with retries and never blocks the operator.

### Why Rspamd first

Among free filters that a single instance can run, Rspamd and SpamAssassin are the two that are complete (block
lists, rules, Bayes, learning). Rspamd is the usual choice of current open mail stacks, it is faster, it has a JSON
API that fits aidesk, and it keeps statistics per user, which gives per-project learning without extra work.
SpamAssassin is older but still maintained and widespread, so it gets an adapter too. This assessment rests on the
documentation of both projects and has not been measured in aidesk; a comparison on a set of real mails from
production belongs to the qualification of the first adapter.

## Measure 4: malware scan with ClamAV

Malware is a question of the content, not of the channel, but it belongs to the same queue: `mail.ingest` scans a
message before inbound processing stores its files, extracts their text or hands anything to a model. The scan is
optional for the instance and switched on per inbound connection.

**Service.** [ClamAV](https://www.clamav.net) runs as an optional Compose service (`clamd` with `freshclam` for the
signatures) behind its own Compose profile. aidesk talks to it over TCP with the `INSTREAM` command and does not link
it, so its GPL licence does not reach aidesk. The instance configures `MALWARE_SCAN_URL` (host and port of `clamd`) and
a timeout; without it the setting is hidden. The adapter sits behind an interface like the filter services, so another
scanner can follow.

**What is scanned.** The raw message as a whole, and each attachment on its own, after decoding, including the files
in archives as far as `clamd` unpacks them. `clamd`'s stream limit (`StreamMaxLength`) is set to at least
`maxRawBytes` (25 MiB), so no message passes unscanned because it is too large; a message that exceeds the limit is
treated as `check_failed`.

**Settings per connection.**

| Setting                          | Values                                                                                                                                                                                               |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scan                             | `off`, `on`                                                                                                                                                                                          |
| Infected attachment              | `strip` (default): the mail becomes a ticket, the file is kept as metadata with the refusal `malware:<signature>` and is never stored; `junk`: the whole mail goes to Junk with the reason `malware` |
| Encrypted archives and documents | `allow`, `suspect` (default: kept, not acknowledged, marked), `strip`                                                                                                                                |

`strip` uses the refusal that attachments already have (`attachment.refusal`), so the desk, the portal and the API
show a refused file the way they show one that the file rules refused today: name, size, reason, no download. A
mail with an infected attachment is never acknowledged, whatever else the checks say, because the sender address is
likely forged.

**Junk and restore.** A mail in Junk because of malware shows no preview of its attachments and cannot be restored
with them: restoring brings back the text, and the infected files stay refused. Erasing works as for any junk.

**Failure.** If `clamd` cannot be reached, the job retries with the usual pause for up to 15 minutes. After that the
mail is processed, its attachments are stored but marked `scan_pending`, cannot be downloaded and are not read by the
worker or a model; a job scans them again once `clamd` answers and then releases or refuses them. The mail is not
acknowledged while files are pending. This fails closed for the files and open for the text.

**Freshness.** The connection status shows the age of the signatures that `clamd` reports. Older than three days
makes the connections that scan `degraded`, so a dead `freshclam` does not go unnoticed.

**Privacy.** `clamd` runs on the instance; message content does not leave it. `freshclam` only downloads signatures.

## Channel defaults

A new connection starts with the measures that fit its kind. Existing connections keep today's behaviour until
somebody changes them. In production the Email Worker delivers through `push` connections; such a connection carries
the same headers as `cloudflare`, so its settings should take over `mx.cloudflare.net` as well.

| Kind         | Built-in checks                                      | Upstream trust                        | Filter service | Refusal in session            |
| ------------ | ---------------------------------------------------- | ------------------------------------- | -------------- | ----------------------------- |
| `imap`       | DKIM `record`, DMARC `record`, no SPF                | provider `authserv-id`, `X-Spam-*` on | optional       | not possible                  |
| `cloudflare` | SPF, DKIM, DMARC `enforce`, ARC `record`, taken over | `mx.cloudflare.net`                   | optional       | not possible                  |
| `push`       | DKIM, DMARC `record`                                 | only if configured                    | optional       | not possible (answered `202`) |
| `smtp`       | SPF, DKIM, DMARC, ARC `enforce`                      | none: aidesk is the first hop         | recommended    | `reject` answered `550`       |

On `smtp`, refusing during the session is the cleanest answer to clear spam: the sending server, not aidesk, owns the
bounce, and no backscatter can arise. A refusal is logged with the reasons but stores no message.

## Failure

A check that cannot run (DNS timeout, filter service unreachable) produces `neutral` with a `failure` code
(`temperror`, `no_address`, `no_trusted_result`, `check_error`). The mail reaches the inbox and is not acknowledged. On `smtp` a failed check may instead be
answered `451` so that the sender tries again later; that is a setting of the connection, off by default.

## What is stored and shown

`ingress.classification.checks` holds one entry per check (source, verdict, score, reasons). Junk kept out by a check
has the reason of that check (`dmarc_reject`, `spf_fail`, `spam_score`, `upstream_spam`). The Junk list and the ticket
view show the verdicts in plain words ("DMARC failed: sender domain asks for rejection", "listed at Spamhaus"); the API
carries the same fields for the Apple app. The settings of a connection show, for each measure, what the channel can
and cannot check.

## Privacy

The built-in checks query only DNS records of the sender's domain. A filter service in the same Compose project keeps
message content on the instance; its DNS block lists send the delivering IP and linked domains to the list operators
as DNS queries, and Spamhaus limits free use (commercial volume needs a DQS key). Rspamd's public fuzzy hashes, which
send hashes of message parts to `rspamd.com`, are off by default. An `http` filter service that runs elsewhere
receives the whole message; the processing overview of the project (M8-A4) lists every filter service with the
content classes it receives.

## Migration

- `junkSensitivity` of a project becomes the `X-Spam-*` and bulk setting of each of its inbound connections; the
  project setting is removed after one release in which both are read.
- The `smtp` receiver stores connecting IP, HELO and TLS in `origin` from the first release on, so the checks have
  data once they arrive.

## Stages

1. **Verdict model and authentication checks** (implemented): the common verdict, `mailauth`, the trusted
   `authserv-id` per connection, the delivering address from `origin` or a trusted `Received` header, the
   per-connection settings in the form, the display in the desk and the API.
2. **Refusal in the SMTP session**: `550` on `reject`, optionally `451` on a failed check.
3. **Spam headers per connection**: the move of the `X-Spam-*` and bulk rules from the project to the connection.
4. **Filter services** (implemented for Rspamd): the `rspamd` adapter with its Compose profile `spam-filter`,
   learning per project, the level per connection. The service is set up per installation through the
   environment (`RSPAMD_URL`, `RSPAMD_PASSWORD`) rather than an administration page, because it is a part of the
   Compose project and its password belongs with the other secrets there.
5. **Malware scan** (implemented): the ClamAV adapter with its Compose profile `malware-scan`, `strip` and `junk`, `scan_pending` and the rescan
   job, the freshness check.
6. **Further adapters**: `spamassassin` and `http`.

## Acceptance criteria

1. A connection with all measures `off` behaves exactly as today.
2. On `smtp`, a mail from a domain with `p=reject` whose SPF and DKIM fail is refused with `550` when the connection
   enforces DMARC and refuses in session, and goes to Junk with `dmarc_reject` when it does not refuse in session.
3. On `imap` with DKIM on `record`, a provider-rewritten mail shows the failed signature and stays in the inbox.
4. An `Authentication-Results` header with a foreign `authserv-id` changes nothing.
5. With Rspamd attached, the GTUBE test mail is junk with `spam_score`; with Rspamd stopped, a new mail reaches the
   inbox with `check_failed:rspamd` and is not acknowledged.
6. An allowed sender is never junk, whatever the checks say.
7. Moving to Junk and restoring reach the learning endpoint of the right service, per project.
8. With the scan on and `strip`, a mail carrying the EICAR test file becomes a ticket whose attachment is refused with
   `malware:` and the signature name, has no stored object and is not acknowledged; with `junk` it goes to Junk.
9. With `clamd` stopped, a mail with an attachment becomes a ticket after the retry window, its file is `scan_pending`
   and cannot be downloaded, and it is released by the rescan once `clamd` is back.

## Open questions

- What `X-CF-SpamH-Score` measures and from which value it means spam.
- Whether files that customers upload in the portal and operators attach in the desk go through the same scan; the
  proposal covers only inbound mail.
