# Provider snapshot extension 1.0

This optional read-only extension is independent of the seven core Provider v1
methods. Its protocol is `ngb-provider-snapshots/1.0`; support is advertised through
`revisionSnapshots` and `cellMapping`. Core schemas do not import the extension.
Browser composition injects `PROVIDER_SNAPSHOT_EXTENSION_CODEC` into
`createProviderClient({codecs:[...]})`; an ordinary client rejects these methods.
The authenticated local proxy continues to transport bounded JSON without parsing
the DTOs or exposing the upstream address or credentials.

## Historical catalogue

`design.listRevisions` params:

```text
{designId,limit:integer(1..128),cursor:null|string<=4096}
```

Result:

```text
{protocol:"ngb-provider-snapshots/1.0",designId,currentRevision,
 snapshots:[{info:{designId,sourceRevision,topModules,moduleCount,updatedAt},
             sourcePass?:string<=256,derivation?:string[<=16],rawProcessCount?:nonnegativeSafeInteger}],
 truncated:boolean,nextCursor:null|string<=4096}
```

Each `info` describes that retained historical snapshot. A service must not replace
the current revision number in its latest `design.getInfo` response to invent past
metadata. Revisions in a page are unique and do not exceed `currentRevision`.
`nextCursor` is present exactly when `truncated` is true. Clients enforce their
requested page size. Cursors are opaque; the reference services bind them to a
catalogue generation and reject a stale generation instead of drifting between
pages. Retention loss is `STALE_REVISION`, not an empty success.

The existing `design.getModuleGraph` method retrieves each selected revision and
the normal DTO-to-IR adapter creates an independent immutable document. Its
document ID belongs to the UI and is not a canonical module name. Compare sides
may therefore hold different revisions of the same canonical module without
renaming the source module or replacing the current Single document.

The browser remembers A (from) and B (to) independently for each design during
the current workbench session. It suggests a pair once, on the first nonempty
catalogue. Reloading or reopening preserves the requested direction. A missing
revision on an incomplete page can be fetched with **Load more revisions**.
When the catalogue is exhausted, an unavailable selection must be replaced
explicitly. An empty catalogue, failed reload or missing side disables Compare.
The occurrence editor preserves each canonical instance as one segment. Its
advanced JSON view uses the same array of strings and the same scope limits.

## Canonical mapping

`design.getRevisionMapping` params are `{from:SnapshotScope,to:SnapshotScope}`.
Both scopes belong to one design:

```text
SnapshotScope={designId,sourceRevision,moduleName,rootModuleName,occurrencePath:string[<=64]}
```

Result:

```text
{protocol:"ngb-provider-snapshots/1.0",mapping:{version:1,from:SnapshotScope,to:SnapshotScope,
 groups:[{id,from:CellRef[],to:CellRef[],change?:added|removed|replaced|rewired|restructured}]}}
CellRef={kind:"cell",canonicalId,displayName,escaped,moduleName,occurrencePath,signalSpan:null}
```

Scopes, refs and optional JSON mapping files use the same closed, bounded contract
in `contracts/provider_snapshot.js`. Groups represent 1:1, 1:N and N:M relationships;
they do not expand into Cartesian pairs. Empty `from` means addition, empty `to`
means removal, and both cannot be empty. Actual source declarations, escaped
identity, occurrence and scope must match. Display spelling never establishes a
match. A Provider's `change` declaration must agree with cardinality and source
facts. No mapping relationship is a claim of formal equivalence.

`compareMappedModules` preserves the old `compareModules` result when mapping is
absent. With mapping, explicit valid groups take precedence; remaining cells may
match by exact canonical identity or a unique full structural signature. Duplicate
signatures are ambiguous and cannot be paired by array order. Signature inputs
include type, parameters, pins, connection direction and ordered expressions,
declared width/signedness and explicit selected spans. A scalar and `[0:0]` remain
distinct; concat/repeat order remains meaningful.

Malformed, unsupported-version, stale or partly invalid mapping yields bounded
`compare.mapping-partial` warning data and conservative heuristic fallback. Invalid
or overlapping groups are quarantined while valid groups survive. The domain does
not log. The owning client/use case reports the original exception once with
document, side, revision and request context, and preserves the current canvas.
Cancelled or superseded requests cannot commit or produce a failure entry.

The Compare configuration row exposes the mapping direction, provenance and
**Mapping Compare** control. Its drawer shares the bottom area with Log and
Diagnostics. Filtering by change type, paging through at most 50 groups per
type and closing the drawer preserve the committed pair and camera. Selecting
a group focuses the corresponding roots on both sides.

## Reference implementations and validation

`tools/mock_eda_provider.mjs --mapping-fixture` adds a separate `mapping_top` design
root with five real change classes and a stable timing branch. The default Mock
graph and capability set remain unchanged. The optional Linux Yosys example
publishes each genuine pass snapshot, records copy-only hierarchy/proc derivation
separately, and derives scoped mapping from canonical names and output wire/bit
evidence. It coalesces overlapping structural evidence into one N:M group, checks
cancellation during bounded work, and never compares snapshot-local numeric bit
IDs across revisions. It does not claim STA or ordered tracing support.

Focused tests are `mapping_compare.test.js`, `provider_snapshot_extension.test.js`,
`provider_client.test.js`, `mock_provider_mapping_fixture.test.js`, and
`mock_provider_snapshots.test.js`. The optional Yosys focused script and
`test:yosys-adapter` validate real process passes and standard revision RPCs without
adding Yosys or Python to the default offline runtime dependency set.
