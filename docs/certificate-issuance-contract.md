# LMS v2 certificate issuance backend contract

Local implementation contract, 22 December 2026. Applies only to v2. No migration,
DB connection, deployment, commit, or push is part of this implementation.

## Storage and scope

`certificate_issuances` stores one row per `(batchId, programId, studentId, kind)`.
`kind` is exactly `kelulusan` or `magang`. Enrollment plus student roles determines
the roster; names and NIM are display data, never identity keys. Multiple classes
in a batch/program do not multiply expected documents. Students with admin,
mentor, or facilitator roles are excluded. Operations cover the entire scoped
roster, independently of frontend filtering/pagination.

Numbers are text, with at most 128 Unicode code points. Only outside whitespace
is trimmed. Leading zeros, case, slashes, internal spaces, and punctuation remain
unchanged; control characters are rejected. There is no number generator or
identity/email/sample-number fallback. No official pattern has been supplied.
The proposed SQL uniqueness scope is **batch + program + kind + official number**,
using exact `C` collation; cross-kind reuse is permitted but never automatic.
Official list owners must review format and uniqueness scope before real entry
or rollout. They are not established as a broader institutional numbering rule.

`docs/sql/certificate-issuances.sql` is reviewed separately as additive DDL. The
entity has `synchronize: false`; it cannot create this table automatically. The
SQL has not been executed. Foreign keys protect referenced IDs, the composite
primary key protects document identity, and the unique constraint protects
synced official numbers. Draft duplicates are allowed for correction and are
reported before sync.

## Admin API

All three routes require the existing session and admin guard. The service also
checks the current stored admin role inside its transaction. UUID parameters,
request validation, and existing permission checks remain in the controller.

Base: `/classes/batches/:batchId/programs/:programId/certificate-issuance`.

| Method/path | Body | Behavior |
| --- | --- | --- |
| `GET` base | None | Load roster, draft/official numbers, revision, counts and publication status. |
| `PUT` base`/students/:studentId/draft` | `{kind, number: string \| null, expectedVersion: integer}` | Save one draft. Missing `number` is invalid; `null` explicitly clears only the draft. Initial version is 0. Successful edits increment the version; unchanged drafts are idempotent. |
| `POST` base`/sync` | `{revision: string, confirmReplacement: boolean}` | Validate and copy all nonblank changed drafts in the scope into official numbers in one transaction. |

The roster response contains:

- `batchId`, `programId`, opaque `revision`, and `releaseState` (`unreleased`,
  `released`, or `mixed`). Send back the revision from the last server read.
- `rows: [{studentId, name, documents: {kelulusan, magang}}]`. Each document has
  `draftNumber`, `officialNumber`, `version`, `status`, `issue`, and `readiness`.
- `summary[kind]: {synced, blank, problem}`. For each kind these counts sum to
  `rows.length`, including roster members without any stored row.
- `complete`: true only for a nonempty roster with every draft synced for both
  kinds and no conflicts. This is **number synchronization completeness**, not
  permission to download or evidence of academic eligibility.
- `metadataConfigured`: true only when both kinds have structurally valid
  reviewed metadata. The production registry is currently empty, so false.

`status` is `synced`, `blank`, or `problem`. A blank draft stays `blank` even if
an older official number exists; sync neither deletes nor reports it as synced.
An unsynced draft has `issue: UNSYNCED_DRAFT`. Other issues include
`DUPLICATE_NUMBER` and `ORPHAN_DRAFT`. Orphan conflicts can prevent sync while
roster counts still cover only expected documents. Sync errors identify those
student IDs and kinds; an admin can clear an orphan draft with its current
version. Successful sync adds `updatedCount`; repeating the same sync writes
neither numbers nor another audit entry.

Readiness codes are `NUMBER_NOT_SYNCED`, `OFFICIAL_METADATA_UNAVAILABLE`,
`PENDING_RELEASE`, `NOT_PUBLISHED`, and `PUBLISHED`. They describe stored number
and snapshot state, **not a fresh logbook eligibility check**. The student read
below is the download authority. Number sync does not change release flags,
logbooks, grades, enrollment, or account/alumni status.

Drafts cannot change while any class in the scope has an active certificate
release; changed syncs are also refused. No-op operations remain allowed. This
includes adding a previously missing number after release: withdraw first,
edit/sync, then release again. The existing withdrawal affects the whole release
scope, not one student or one document. Replacing an existing official number
requires `confirmReplacement: true`; return conflict details to the admin before
requesting that confirmation. Blank drafts cannot erase official numbers.

Concurrency/conflict responses use HTTP 409 with machine-readable `code`:
`STALE_DRAFT`, `STALE_REVISION`, `RELEASE_ACTIVE`, `SYNC_CONFLICT`, or
`CONCURRENT_CHANGE`. `SYNC_CONFLICT` includes `{studentId, kind, code}` conflicts,
including `REPLACEMENT_CONFIRMATION_REQUIRED`. Other validation/role/scope errors
use the existing HTTP 400/403/404 behavior.

Every operation uses the transaction manager, locking all matching class rows
in ascending class ID order, consistent with release toggles. Sync detects
conflicts before any write, rereads all stored results before reporting success,
and rolls back on reconciliation, database, or audit failure. SQL uniqueness/FK,
serialization, and deadlock errors become a retryable `CONCURRENT_CHANGE`.
Draft/sync audits record actor, scope, document identity and before/after numbers;
they remain admin-side data.

## Release and withdrawal

Existing program release endpoints and admin/Head Program permissions remain.
Scope still selects the program's active-batch classes, falling back to all its
classes when none match. Certificate release still requires all selected
transcripts released; missing Massive grades remain warnings, not a whole-program
release failure. The release response retains its existing fields and
`incompleteStudents`; a new certificate release also returns:

```json
{
  "publicationSummary": [
    {
      "batchId": "selected-batch-id",
      "documents": {
        "kelulusan": {"ready": 0, "blocked": 2},
        "magang": {"ready": 0, "blocked": 2}
      }
    }
  ]
}
```

These counts are deduplicated per batch/program student; `ready + blocked`
equals the roster size for each kind. Release success does not imply publication.

Snapshots, class release flags/timestamps/actors, and the release audit use the
**same transaction manager**. Before a new certificate release, stale snapshots
are cleared in the transaction. Eligible documents get a JSONB snapshot with
`{releasedAt, payload}` tied to that release timestamp. Any snapshot, class-save,
or audit failure rejects the transaction. Program release and withdrawal do not
write user/account/alumni status.

Both certificate withdrawal and transcript withdrawal clear publications for
all affected batch/program scopes. Transcript withdrawal also clears certificate
release flags as before. Official/draft numbers and versions survive withdrawal.
Re-release constructs a new snapshot from the then-current validated data.
Legacy or mixed active certificate scopes are never silently backfilled: a
scope with any preexisting certificate release is blocked for publication during
that release attempt. Withdraw the program scope and release again.

Batch dates are loaded through the release transaction for existing logbook
requirements without locking nullable joins. Publication requires all required
logbooks and month 1 accepted. A missing number or invalid payload blocks only
that student's document kind.

## Reviewed metadata and Massive score gate

`src/classes/certificate-metadata.ts` is a private, code-reviewed registry keyed
by batch and program. **It is intentionally empty.** No request, environment
value, sample PDF, test fixture or runtime override can populate it. Real
publication remains blocked until approved program/batch names and dates,
issuance place/date/signatories, final template/assets and rights, and exact
Massive skill IDs/descriptions/categories/scale are reviewed together. No assets
or official metadata have been invented. This backend returns data, not a PDF
renderer or approval of an existing frontend template.

Both kinds require real nonblank name, NIM, institution and study program. No
legacy display fallbacks are used in certificate payloads. Invalid/missing
metadata, dates, recipient fields, or official numbers fail closed.

Kelulusan requires a complete, exact, unique mapping of the visible Massive
rubric items to reviewed skills, with finite, in-range scores and an explicit
`certificateMassiveReady` result. It uses `massiveItems` and `totalMassiveScore`,
never Micro or blended `finalScore`/predicate. Existing recap calculations,
rounding and visibility rules remain. Certification is stricter than recap's
`hasScore`/`missingMassiveCount`: partial competency/child graphs, invalid weights,
cycles, missing children, unphased assignment fallback, Micro children/shared
Micro competency IDs, and floor-clamped or invalid aggregates are withheld.
Finite direct/imported Massive scores and complete Massive-only children may
qualify; recap warnings alone are not publication readiness.

Existing imported competency/rubric score storage has no batch foreign key.
Repeat enrollment in another batch of the same program makes Kelulusan score
attribution ambiguous and blocks it; Magang can still qualify. A later approved
batch-specific attribution model is separate work. Magang never includes any
grading table, score or predicate, and is independent of missing Massive scores.

Publication freezes the number, recipient, official program/issuer metadata and
Kelulusan grades. Subsequent live profile/grade/metadata text edits do not rewrite
that snapshot. Current release/logbook checks and availability of valid reviewed
metadata still gate access. Removing the reviewed scope locks access. Correction
requires withdrawal and re-release; never recompute a downloadable document from
live grades or combine it with fallback fields from the legacy response.

## Student my-grades response

`GET /classes/my-grades` retains its existing array, Micro transcript behavior,
legacy grade fields and `certificateLocked`/`certificateLockReason` gate. Those
legacy gates describe release/logbooks and are **not document readiness**. The
new sole authority for certificate download is each result's `documents`:

```ts
type LockedDocument = { locked: true; lockReason: string };
type ReadyDocument = {
  locked: false;
  lockReason: null;
  officialNumber: string;
  recipient: { name: string; nim: string; institution: string; studyProgram: string };
  program: { name: string; batchName: string; startDate: string; endDate: string };
  issuance: { place: string; issuedOn: string; signatoryName: string; signatoryTitle: string };
  grading?: { // Kelulusan only; absent on Magang
    items: { id: string; name: string; category: 'Hard Skill' | 'Soft Skill'; description: string; score: number }[];
    totalMassiveScore: number;
  };
};
type Documents = {
  kelulusan: LockedDocument | ReadyDocument;
  magang: LockedDocument | ReadyDocument;
};
```

The server queries records by the authenticated student's ID and that exact
batch/program. Each ready payload is projected from its frozen JSONB snapshot;
unknown fields are stripped. Locked documents contain **only** `locked` and
`lockReason`, with no number, identity, issuer or grades. Magang strips grading
fields even if malformed storage contains them. Missing/malformed payloads,
stale release timestamps or mismatched official numbers cannot unlock a document.

Lock priority is the existing release/logbook reason first, followed per kind by
`NUMBER_NOT_SYNCED`, `OFFICIAL_METADATA_UNAVAILABLE`, or `NOT_PUBLISHED`.
Existing reasons include `CERTIFICATE_NOT_RELEASED`, `LOGBOOK_INCOMPLETE`,
`TRANSCRIPT_NOT_RELEASED`, and `LOGBOOK_MONTH1_INCOMPLETE`. One kind may unlock
while the other remains locked. FE must use only the corresponding ready payload
for printing; it must not use synced drafts, legacy grade fields, fabricated
numbers, sample metadata, or the legacy certificate gate to enable download.

## Offline verification and remaining gates

Focused suites cover admin wiring already present at the resume checkpoint,
transaction manager integration, release-to-student frozen payloads, both
withdrawals and re-release, per-kind locks, empty/malformed metadata, Massive-only
and partially graded sources, roster deduplication/counts, sync idempotence,
replacement confirmation, stale versions, duplicate official/draft numbers,
orphans, and rollback/error paths using repository mocks and a rollback-capable
memory transaction adapter. They initialize no database or application server.
Mocks validate control flow; they do not prove PostgreSQL lock/constraint
behavior or PDF layout/interoperability.

Real SQL application, concurrent PostgreSQL tests, approved official registry
entries/assets, frontend consumption of `documents`, template/PDF review,
staging integration/UAT, and deployment remain separate gates. Nothing in this
contract authorizes those actions or production issuance.
