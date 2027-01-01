# Risk-based Kingdoms Restored releases

The controller keeps routine compatible releases, independent recovery maintenance
and high-risk releases in separate protected operations. Nothing here enables a
schedule. The published image, deployed predecessor and safety results are exact
commit and immutable digest bindings. GitHub **Production** approval remains
required.

| Operation | Admission | Side effects |
| --- | --- | --- |
| Compatible application | Exact reviewed deployed-to-candidate diff, unchanged database contract, bidirectional persistence and overlap, live read-only catalog and privacy guards, pullable rollback image, qualifying recovery coverage | One game image promotion and a small health receipt |
| Recovery maintenance | Protected backup-only capture, protected independent restore or existing archive authentication, with separate owner authorization and capacity, cost and retention checks | Recovery evidence and approved artifacts only |
| High-risk release or destructive operation | Existing full recovery, migration, preservation and per-target requirements | Only the approved migrations or disposition. Destructive retention always uses its own scoped approval and audit |

Any uncertain or incompatible diff goes to full review. Schema and migration
changes, recovery or release authority beyond the one-time bootstrap, auth,
payments, privacy, economy contracts, dependencies, installed rulesets and
destructive operations stay outside the normal compatibility classifier.

## Routine application operation

Use `image-release`, `promote=true`, an exclusive editing window and the exact
prepared image selectors. `application_only` selects `compatible-application-v2`
and carries:

- `baselineSha`, `baselineImage`, `baselineDeploymentId` and a verified
  `schemaDigest` from the live game role.
- `changeDigest`, `compatibilityDigest` and the unedited owner
  `reviewCommentId`. The existing review JSON starts with
  `KR_COMPATIBLE_RELEASE_V1` and binds the exact Git delta, candidate OCI
  digest, predecessor, database contract, test report and rollback results.
- `receiptRunId` and `receiptArtifactId` from independent restore
  authentication, plus either the native `snapshotId`, `volumeId` and
  `volumeInstanceId`, or a `point` object with `runId`,
  `receiptArtifactId` and `receiptArtifactDigest` from a protected
  logical backup-only run.

The routine gate never launches a worker or creates a snapshot, archive or
restore copy. It reads the immutable point metadata and the small authenticated
receipts. It verifies the actual running predecessor, archived independent
evidence, image platform and manifest, exact registry pull, reviewed Git
ancestry and exact Railway staging. The runtime pre-deploy transaction is
read-only, with bounded checks for migrations, installed rulesets, privileges,
population, recovery epoch and erasure continuity. The live readiness and
anonymous login checks must pass. A changed proof, target, pending state or
registry binding stops promotion. The previous v1 format and historical Gabe
format keep their original limits.

A normal rollback separately approves `image-code-rollback`. Supply the live
`deploymentId`, the retained independent receipt IDs and exactly one source
point in `rollback_from`. The controller reauthenticates the signed immediate
predecessor and the current recovery evidence. Routine promotion and rollback
never perform a production database restore and have no unsafe retry fallback.

## Recovery objectives and bounds

| Evidence | Proposed operating objective | Admission and retention |
| --- | --- | --- |
| Native source point | Capture daily, nominal source RPO 24 hours | Completed snapshot on the exact primary volume, at most 30 hours old and retained for at least 72 hours after the proof window. Confirm schedule availability at the actual occupancy. |
| Logical source point | Same 24-hour cadence when native capture is unavailable, only with approved and measured cost | Same 30-hour gate. Original MVCC timestamp, verified owner recipient, source identity, same epoch, ciphertext integrity and protected producer provenance. One capture attempt per UTC day. Dedicated bucket expiry five to seven days for this producer, eight days for its immutable GitHub archive and 14 days for its small verification receipt. |
| Independent off-volume data | At least one verified recoverable off-volume capture each week, nominal provider-loss RPO seven days | Capture time and availability drive RPO. In native mode a separate logical checkpoint no less often than weekly can supply the off-volume copy. Confirm timely access to the archive, key and journal. Eight-day GitHub retention leaves one day of rollover for a weekly checkpoint. |
| Independent full restore | Monthly and after material changes. Measure the complete recovery from incident declaration. Target RTO two hours. | Require the original restore with full preservation and key authentication within 35 days for v2, and matching current epoch, recipient and material boundary. The 35-day tolerance allows calendar and review headroom. It does not extend the source RPO. Keep at least two newest authenticated independent recovery anchors, plus existing holds and protected archives. Retain protected original restore evidence 90 days under existing controls. |

If a native point cannot be taken, a manual, protected `logical-recovery-point-v1`
dispatch uses `image-release` with `promote=false`, exact prepared image selectors
and the baseline, schema and independent receipt identifiers. Set
`KINGDOM_LOGICAL_RECOVERY_POINT_ENABLED=true` only after explicit approval of
the financial and capacity model. The existing worker uses a read-only MVCC
export, encrypted conditional upload, round-trip verification, and no full
restore. An independent protected download verifies the exact archived bytes
before writing its small receipt. The producer must skip promotion. Missing
lifecycle, conditional attempt claim, owner key or transfer evidence fails
closed. Upper worker, archive and per-attempt cost guards remain in force.

A material change includes a schema or data-contract change, database engine,
dump/restore or preservation tooling change, source/target or role changes, a
changed encryption recipient, or a privacy/population recovery epoch change.
Routine code must remain in the classifier's narrow scope. The signed recovery
floor follows the independently verified deployed baseline and any newer
`KINGDOM_RECOVERY_NOT_BEFORE` time from the protected owner after an
infrastructure change. Epoch, catalog or privacy drift also stops runtime
admission. After a material change require successful full independent
qualification of the new state. Re-authenticating an older archive does not
refresh its original restore date. If a scheduled or owner-run checkpoint
misses a deadline, stop routine rolls and continue serving the live game.

No permanent duplicate of routine backup data is required. Roll retention after
the new immutable object and receipt are independently verified. Never apply a
bucket-wide expiry or automatically retire warm databases, recovery anchors,
legal holds or historical evidence. The existing copy retirement system
requires separate signed scopes. A move to cold anchors plus an on-demand
restore target also requires actual capacity, key retrieval, journal, timed
recovery and owner approval.

## One-time exact bootstrap

The existing live predecessor cannot parse the v2 authorization. Use a separate
normal PR review, exact trusted merge, owner Production approval and
`KINGDOM_RELEASE_BOOTSTRAP_SHA` pinned to the reviewed protected commit. The
`compatible-bootstrap-v1` profile accepts only the verified prior deployment
and image and a Git delta limited to reviewable release machinery. It compares
base layers, runtime configuration and unchanged built game bytes against two
authenticated images. Only the archive bound declaration in the shared protocol
can differ outside the existing controller exclusions. The comparator checks both
whole-file hashes, restores the single old declaration in memory, and verifies
the original hash again. File metadata must still agree. The independent approved review must bind the candidate
and explicitly attest to runtime parity, both-direction rollback and the
controller review. No gameplay, schema, operator or archive cutover is part of
bootstrap. Conditional create of a durable claim permits one stage for that
predecessor deployment. An uncertain claim or rollout remains held for
read-only reconciliation.

Bind the same forward and reverse recovery point and exact independent
evidence. Both directions keep the original 60-minute predecessor limit and
72-hour retention. Forward needs at least 30 minutes left after evidence
verification to cover two protected admissions and readiness checks. Have the
owner present for the reverse decision. A native reverse uses the old image's
unprofiled read-only application proof. A logical reverse uses the existing
restricted inline pre-deploy mechanism with an exact predecessor pin and a
purpose-specific signed proof. Its live role, journal, realm epoch and
outstanding password-reset checks remain mandatory. After exact old-image
health and login, restore the standard pre-deploy command through a precise
configuration-only, no-deploy receipt. Ambiguous provider state stops
immediately. Successful reverse returns legacy gameplay and puts release re-entry
on hold. The exact one-time claim stays consumed. Qualify a new protected
transition or the original full release path before another promotion. Do not
reuse the old inline proof as ordinary legacy admission. After the hour the
legacy bridge cannot mint a new rollback
approval. Further incident recovery requires a newly qualified recovery point
and separate protected review. The one-shot route does not enable the routine
lane or approve the recovery cadence.

## First Land and NPC storage release

The `compatible-application-v2` controller can review the combined Land #128
and NPC #129 delta immediately after the signed forward bootstrap. Admission
matches a single commitment to the ten reviewed Git entries, including each
file mode and the original and replacement blob. It also checks the bootstrap
runtime against protected `371faede6af7f7cacacb89cee50d39ea7006fdf4`, allowing
only the two comparison modules and the seven pinned capture correction
blobs within the build inputs. Missing pins and other changed paths fail closed. The safety job checks the scope and the owner's review. The protected
job also verifies the live deployment's signed bootstrap proof and exact
configured bootstrap SHA before it can issue a release proof.

The read-only catalog, ruleset, privilege, milestone, privacy and recovery epoch
checks run unchanged. Land settlement, ledger posting and estate purchase are
imported transitively, but those writers are outside the executed pre-deploy
checks. The combined application review must still confirm exact payout and
ownership under overlap, old and new NPC receipt and battle replay, and complete
human and mixed snapshots. The same qualified source point can serve the product
release while its v2 freshness, epoch and retention checks pass. The product
release does not capture a backup or create a restore copy. Its qualified
code-only rollback is the authenticated bootstrap image.

## Logical capture bounds

The encrypted file gets at most 4,950,000,000 bytes inside a 5,000,000,000-byte
ZIP envelope. The remaining 50 MB covers the manifest and packaging. Use one
conditional PUT and no recompression of encrypted logical points. Both downloads
and the encrypted digest, age round trip and archive list remain mandatory.
The runner checks space for two concurrent copies and 128 MiB before claiming
the UTC day. The daily claim remains consumed even on worker failure.

The worker solves for the largest dump within source bytes, the encrypted limit
and free blocks after reserving 128 MiB. Count a 64 KiB header allowance,
16 bytes per 64 KiB chunk plus one extra tag, a 4 KiB identity and per-file
rounding. At 4 KiB blocks, full admission requires more than 10,032,955,392 free
bytes for up to 4,948,726,256 plaintext bytes. Less space lowers the file limit.
Before opening the snapshot require space for at least 125% of the unfinished
2,948,951,424-byte dump or the full smaller source. Recheck each later phase.
These are capacity ceilings. Neither the completion size nor throughput is
guaranteed. Stop on a size or time failure without retrying.

At the reviewed maxima the Railway estimate is $0.6522 for this attempt's
direct phases, including 4% transport overhead and eight object-days, plus
$0.131 for source memory and $0.147 reserved for failed run 53055185459
including its own memory tail. The $0.9302 total must remain within $1 at
live limits. GitHub minutes and storage are separate. This estimate neither
authorizes a schedule nor guarantees the eventual invoice.

## Cost admission and rollout

Prefer supported daily native snapshots with weekly off-volume capture and
monthly full verification only after actual provider support and spend are
confirmed. Daily logical is a fallback when the monthly bill supports it.
Count volume and snapshot exclusive bytes, rolling encrypted-object volume,
GitHub artifact storage, public egress and source/worker RAM and CPU. The
per-capture cost guard does not cap the monthly bill. Keep the 5 GB primary
reserve and require verified independent volume and worker scratch headroom
for any full recovery operation. Continue to hold cadence activation when
those measurements or the cost model fail.

Keep the existing `KINGDOM_COMPATIBLE_RELEASE_ENABLED=true` gate off until the
approved routine lane and recovery coverage both qualify. Land is the first
separate exact-diff review, followed by compact NPC history writes. Their
existing results remain reusable. They do not become eligible simply because
the controller changes. Compression that changes schema and irreversible
expiration remain separate reviews. Measure incremental replica overlap,
memory byte-seconds, CPU and egress for the $0.01 routine-release target, and
health and p95/p99 game latency before claiming savings.

[Railway resource prices](https://docs.railway.com/pricing/plans#resource-usage-pricing) · [Railway backup constraints](https://docs.railway.com/volumes/backups) · [GitHub Actions billing](https://docs.github.com/en/billing/reference/actions-runner-pricing)
