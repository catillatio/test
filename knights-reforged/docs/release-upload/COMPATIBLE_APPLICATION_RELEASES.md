# Compatible application releases

This lane is disabled unless the owner separately sets the protected
`KINGDOM_COMPATIBLE_RELEASE_ENABLED=true`. PRs #120–126 qualify its building
blocks. The new lane cannot bootstrap itself. The first image carrying it must
go through the full protected path and be qualified as a rollback target.
The existing CSS and Gabe profiles keep their original clocks and authority.

## Admission and rollback

| Result | Required evidence |
| --- | --- |
| Presentation | Existing stylesheet edits and permitted supporting changes. Review the actual visual and request behavior. |
| Compatible application | Existing, specifically reviewed gameplay code, browser code or templates. Demonstrate that both images handle persisted state and runtime requests in both directions. |
| Full | Unclassified change, release or deployment code, database schema or migrations, dependencies, installed rulesets, identity, payment, privacy, economy contracts, settings, scheduler ownership, renames, unusual Git entries or a breaking data change. |
| Hold | Missing reviewer evidence, changed deployed baseline, unqualified rollback image, stale or missing recovery coverage, catalog drift, or uncertain Railway state. |

Use the exact successful Railway deployment, its signed source and immutable
image as the baseline. The controller checks ancestry and the complete raw Git
delta, including old and new blob IDs and file modes. Paths that can affect the
trusted pre-deploy checks are outside the compatible allowlist. The classifier
limits what the owner can consider. It does not infer persistence compatibility
from a filename. Any uncertainty goes to full review.

Before approving a compatible promotion, retain a synthetic test report with
the two commit SHAs, immutable image identities, live deployment ID and change
digest. Exercise the changed requests, existing saved records, receipt or
idempotency replay where relevant, and writes/readbacks in both image orders
against the same disposable schema. Check concurrent old/new execution and
once-only background effects when either image can run the affected code.
Presentation-only proof may use the existing no-runtime-change checks and
focused browser evidence. Record which cases ran and the exact results. The
owner checks that report and posts a new comment on the release PR. The first
line must be the literal `KR_COMPATIBLE_RELEASE_V1`, followed by the JSON
object below. Set `compatibilityDigest` to the SHA-256 of the exact stored
comment body (UTF-8, including its first line) and `reviewCommentId` to its
GitHub comment ID. The controller authenticates the unedited owner comment and
matches it to the exact release pair. This is the owner's review of test
evidence and does not infer behavioral equivalence. Keep normal exact-head CI
and production-branch check requirements.

```json
{
  "baselineSha": "live commit SHA",
  "baselineImage": "live digest-pinned image reference",
  "baselineDeploymentId": "live deployment UUID",
  "candidateSha": "exact protected candidate SHA",
  "candidateManifestDigest": "candidate sha256 manifest digest",
  "changeDigest": "raw delta SHA-256",
  "classification": "compatible",
  "schemaDigest": "reviewed live-role fingerprint",
  "testReportSha256": "SHA-256 of the private synthetic test report",
  "results": {
    "databaseContract": "unchanged",
    "requests": "passed",
    "rollback": "passed",
    "bidirectionalPersistence": "passed",
    "overlap": "passed"
  }
}
```

For `presentation`, set `bidirectionalPersistence` and `overlap` to `unchanged`
only after confirming that neither path is affected. Publish only the bounded
summary and hashes. Keep test details containing account or configuration
information out of the comment. Post a new comment when the pair or tests change.
Read back the stored body before hashing so local newline handling cannot
change the review digest:

```sh
gh api "repos/catillatio/test/issues/comments/$REVIEW_COMMENT_ID" |
  node --input-type=module -e '
    import {readFileSync} from "node:fs";
    import {createHash} from "node:crypto";
    const comment=JSON.parse(readFileSync(0,"utf8"));
    console.log(createHash("sha256").update(comment.body).digest("hex"));
  '
```

Compute the `changeDigest` in the reviewed candidate checkout:

```sh
git diff --raw -z --no-abbrev --no-renames --no-ext-diff --no-textconv \
  --no-relative --ignore-submodules=none "$BASE_SHA" "$CANDIDATE_SHA" -- |
  BASE_SHA="$BASE_SHA" CANDIDATE_SHA="$CANDIDATE_SHA" node --input-type=module -e '
    import {readFileSync} from "node:fs";
    import {inspectApplicationChange} from "./knights-reforged/deployment/release/application-change.mjs";
    console.log(JSON.stringify(inspectApplicationChange(readFileSync(0), process.env.BASE_SHA, process.env.CANDIDATE_SHA)));
  '
```

Use the existing protected `image-release` dispatch with promotion, exclusive
window and preconfigured registry credentials. Set `application_only` to an
exact JSON object containing `profile: "compatible-application-v1"`,
`baselineSha`, `baselineImage`, `baselineDeploymentId`, `schemaDigest`,
`changeDigest`, `compatibilityDigest`, `reviewCommentId`, `snapshotId`, `volumeId`,
`volumeInstanceId`, `receiptRunId`, and `receiptArtifactId`. The unprivileged
safety job displays the classifier result before the owner approves Production.
The protected job repeats it for the actual running source, verifies the
rollback artifact, proves the predecessor can be pulled, verifies the recovery pair, and signs a proof valid for at most ten
minutes. Review the live role catalog digest with the existing read-only tool.
The image independently checks catalog, privileges, installed migrations,
rulesets, startup reconciliation and the original recovery epoch in one
read-only transaction. Health and anonymous login still gate completion.

Routine promotion creates no snapshots, archive uploads, worker deployments,
recovery copies or migrations. The controller retains a small health receipt
with rollout timing and deployment IDs for provider cost attribution.
The protected job pulls and probes the candidate once, then rechecks its
immutable manifest rather than downloading the same layers again. Locked npm
cache entries are reused without changing tests or builds. Partial Git history
transfer keeps the tree ancestry and delta while fetching only needed blobs.
The rollout retains the current single replica, provider overlap, memory and
health settings. Qualify any future drain or replica change separately.

For code-only rollback, separately approve `image-code-rollback` with the
exclusive window and `rollback_from` JSON containing `deploymentId`,
`snapshotId`, `volumeId`, `volumeInstanceId`, `receiptRunId`, and
`receiptArtifactId`. Use the now-running forward deployment and the latest
applicable scheduled recovery pair. The controller accepts only its signed
immediate predecessor. It reauthenticates the predecessor, source epoch and
recovery evidence, then queues the same ordinary read-only pre-deploy guard.
No automatic rollback, production database restore, or special start command
is used. An ambiguous rollout needs read-only reconciliation before any retry.

## Recovery independent of release frequency

| Evidence | Cadence and bounds |
| --- | --- |
| Source volume snapshot | Daily native Railway schedule. Nominal same-provider RPO 24h. Pause routine promotion when a completed, correctly mounted source snapshot is older than 30h or has less than 72h retention after admission. Use the provider's six-day daily retention if qualified on this volume. |
| Independent off-volume recovery | Weekly protected non-promoting restore and owner-key archive authentication, on its own maintenance calendar. Nominal fallback RPO seven days. The original successful restore must be at most eight days old with both artifacts retained for at least 72h. A fresh authentication receipt cannot extend the original restore date. |
| Recovery time | Target two hours from incident declaration to exact-image readiness with reconciliation. A prior complete worker reported at 54m48s. That excludes key retrieval, protected approval and cutover. Qualify the full RTO before relying on the schedule. |

RPO targets assume successful scheduled captures. During an incident, recent
writes can be lost after the selected recovery point. A native volume snapshot
does not claim an independent restore. Provider-wide loss uses the off-volume
fallback. Pause routine promotion if either class misses its admission bounds
or the live recovery epoch, recipient, deployment or privileges change.
Use a source snapshot captured after the chosen independent restore request.
During the weekly handoff, the older recovery pair remains usable while it
still satisfies every bound.

The weekly operation reuses a protected `image-release`, `promote=false`,
`record_rehearsal=true`, and subsequent `archive-authenticate`, with no automatic
dispatch. Coordinate the cadence under the existing release mutex. Require one
owner-reviewed operation per window, capacity and scratch admission, and no
competing release or recovery operation. Watch for missed daily and weekly
captures at 26 hours and seven days. Confirm that the daily schedule actually
completes on the source volume. Treat successful scheduled capture as a
production eligibility gate.

Existing required full releases keep their original protection and retention.
Keep the two newest verified warm anchors and all pinned, rollback, pending,
emergency and externally held copies. The weekly starter plan reuses 90-day
protected archive expiry and the signed exact-target retirement controls.
Before any unattended cadence, separately approve a prospective checkpoint
namespace with bounded encrypted-object retention, short duplicate artifact
retention, and a two-anchor warm-copy plan. No bucket-wide expiry. New warm
copies consume real space until independently approved retirement executes.
The schedule must stay held if that rotation cannot maintain safe headroom.
Historical objects, snapshots, journals and databases retain their standing
protections. [Retirement lifecycle](../retention/LIFECYCLE_COMPLETION.md)

## Verify recurring and per-update cost

Use the deployment IDs and timing in the health receipt to measure actual
old/new replica overlap. Multiply measured incremental memory byte-seconds,
CPU time and public egress by the provider's rates. Keep scheduled snapshots,
encrypted-object storage, independent verification and Actions charges
separate from the routine increment. Check actual invoices against estimates.

The routine lane performs zero backup exports or restore allocations. Retain
only the small protected release evidence. Meter the independently approved
recovery cadence separately before crediting savings. Keep historical
retirement and any replica, resource or health change behind separate review.
[Railway prices](https://docs.railway.com/pricing/plans#resource-usage-pricing) · [Snapshot schedules](https://docs.railway.com/volumes/backups) · [Actions rates](https://docs.github.com/en/billing/reference/actions-runner-pricing)
