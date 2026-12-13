# Contributing

Use [the implementation plan](docs/plans/initial-product.md) for the initial
product scope, decisions, dependencies and acceptance criteria. Its linked epic
and milestone issues own current execution state and evidence. UI interaction
examples live in [the design companion](docs/design/ux.md).

Use English repository content and Conventional Commits. Application bootstrap
must apply the supplied gitrepo TypeScript standard, standalone pnpm and the
user-approved Node-26-only CI. This documentation does not claim a completed
bootstrap or qualified application.

Implementation PRs use non-closing references for partial milestone deliveries.
Reference stable criterion IDs and exact code/input/run identities in evidence.
Close a milestone only after all applicable acceptance and dependency evidence
is current; merging a slice is not complete qualification. Requirements change
through reviewed plan changes, not a duplicated checklist in issue bodies.

## Contribution licence

PostAIngang was previously called **aidesk**. The published v1 licence uses
that name. The repository and acceptance text remain the same.

You license your contributions to everyone under
[Apache-2.0](LICENSES/Apache-2.0.txt) and retain your copyright. Apache-2.0
allows reuse under its terms, including in proprietary products. The project
as a whole is distributed under [GPL-3.0-or-later](LICENSE).

Read the full [English Contribution Licence](CONTRIBUTION-LICENSE.md) and the
[German version](CONTRIBUTION-LICENSE.de.md) before submitting code.

1. As an external pull request author, commit author, or named co-author,
   post the exact declaration as an unedited top-level comment from your own
   GitHub account.

   `I accept CONTRIBUTION-LICENSE v1 and license my contribution to this pull request under Apache-2.0.`

2. Sign off on every commit containing your material using `git commit -s`.
   Every named co-author adds a matching `Signed-off-by:` trailer. Use an
   email address GitHub links to your account for the commit or co-author
   trailer. If the check reports an unlinked author, correct the attribution
   and push again.
3. Identify third-party and AI-assisted material, including applicable sources
   and licences. Obtain permission for employer-owned or confidential material
   before submission.

GitHub requires the `contribution-licence/v1` status to pass before merging
into `main`. The check runs on pull request updates and when comments are
posted, edited, or deleted. To fix a typo in a declaration, post a fresh
comment. The check verifies GitHub's author attribution and reports on the
current pull request head. Use a unique head commit for each open pull request.
The project owner and approved project bots are exempt for their own work on
same-repository pull requests. External authors on those pull requests still
need their own declarations and sign-offs.

For distributions that include Apache-2.0 contributions, include the
[Apache-2.0 licence text](LICENSES/Apache-2.0.txt) and preserve applicable
notices as required by section 4 of that licence.
