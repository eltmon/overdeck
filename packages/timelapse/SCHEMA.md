# Timelapse data, schema v1

`@overdeck/timelapse` reads one data contract, schema v1, in two equivalent forms:

- the **object form** (`TimelapseData`), which is easy to produce by hand or from a host application;
- the **packed form** (`PackedTimelapseData`), a compact wire encoding that the CLI and the token spend report write.

`mount()` accepts either form. A packed value is recognized by its `format` field, unpacked, and then validated. The types live in `src/core/schema.ts` and `src/core/packed.ts`, and both are exported from the package root.

## Units and ordering

- Every `t` is a **Unix epoch time in seconds**, for example `1768701324`. It may have a fractional part, but the packed form round-trips exactly only for integers (see "Packed form").
- `events` are sorted **ascending by `t`**. Events with the same `t` keep their commit order: the order of the changes inside a commit is preserved.
- `path` is a repository-relative path with `/` separators, for example `src/core/index.ts`. It never starts with `/`.

## Object form

```ts
interface TimelapseData {
  schemaVersion: 1;
  meta?: { title?: string; ref?: string; refDate?: number; source?: string };
  events: TimelapseEvent[];
  milestones?: Milestone[];
  tracks?: Track[];
  attributes?: Attributes;
}

interface TimelapseEvent {
  t: number;                    // epoch seconds
  path: string;                 // repository-relative, no leading "/"
  action: 'A' | 'M' | 'D';      // added, modified, deleted
  author?: string;              // display name only; builders never read emails
  commit?: string;              // commit hash
}

interface Milestone { t: number; label: string; href?: string }

interface Track {
  id: string;
  label: string;
  kind: 'markers' | 'heat';
  points: TrackPoint[];
}
interface TrackPoint { t: number; value?: number; label?: string; href?: string; color?: string }

// Commit hash -> { key: value }. setColorBy(key) colors files by the value of
// the commit that last touched them.
type Attributes = Record<string, Record<string, string>>;
```

Field notes:

- `meta.ref` is the full commit sha the data was built from, and `meta.refDate` is that commit's committer time in epoch seconds. Builders write no wall-clock timestamp, so the same ref always produces the same bytes.
- A **rename** is two events in the same commit: `D` for the old path and `A` for the new path. A copy is an `A` for the new path.
- A **milestone** is a dated label. The player shows it as a tick on the timeline rail and as a caption when playback crosses it.
- A **track** is an optional overlay series on the rail. `markers` draws one mark per point; `heat` shades the rail by `value`.

### Tolerance for inconsistent history

Valid data can still be inconsistent, for example when a host sends an `A` for a file that already exists. The player never throws for this: an `A` on an existing path acts as `M`, an `M` on a missing path acts as `A`, and a `D` on a missing path is ignored.

## Validation rules

`validateTimelapseData(value)` returns `{ ok: true, data }` or `{ ok: false, errors }`. Each error is `{ path, message }`, where `path` names the offending field, for example `events[3].t` or `tracks[0].kind`. Validation reports **at most 20 errors**.

| Rule | Error path |
| --- | --- |
| `schemaVersion` is exactly `1` | `schemaVersion` |
| `events` is an array | `events` |
| Every `t` (events, milestones, track points, `meta.refDate`) is a finite number of 0 or more | `events[i].t`, `milestones[i].t`, `tracks[i].points[j].t`, `meta.refDate` |
| `path` is a non-empty string that does not start with `/` | `events[i].path` |
| `action` is `A`, `M` or `D` | `events[i].action` |
| `events` are sorted ascending by `t` | `events[i].t` of the first event earlier than its predecessor |
| `kind` is `markers` or `heat` | `tracks[i].kind` |
| `author`, `commit`, `href`, `label`, `color` and `meta` strings are strings when present | the field's path |
| `value` is a finite number when present | `tracks[i].points[j].value` |
| Every attribute value is a string | `attributes["<hash>"]["<key>"]` |

`mount()` throws `TimelapseDataError` (with `.errors`) when validation fails.

## Packed form

```ts
interface PackedTimelapseData {
  format: 'overdeck-timelapse-packed';
  schemaVersion: 1;
  meta?: TimelapseMeta;
  paths: string[];      // unique paths, first-seen order
  authors: string[];    // unique author names, first-seen order; "" means no author
  commits: Array<[dt: number, authorIndex: number, hash: string, changes: number[]]>;
  milestones?: Milestone[];
  tracks?: Track[];
  attributes?: Attributes;
}
```

Encoding rules:

- `pack()` walks the events in order and starts a new commit entry whenever `(t, commit, author)` changes. Events with no `commit` are grouped by `(t, author)` under hash `""`.
- `dt` is the commit's `t` minus the previous commit's `t`. The first commit's `dt` is its absolute `t`. `unpack()` rebuilds each `t` by summing the deltas, so fractional times can pick up floating-point rounding; integer times round-trip exactly.
- Each change is `pathIndex * 4 + code`, where `code` is `0` for `A`, `1` for `M` and `2` for `D`.
- `unpack()` omits `author` when the author is `""` and omits `commit` when the hash is `""`. So `unpack(pack(x))` deep-equals `x`, except that an explicit empty-string `author` or `commit` reads back as absent.
- `meta`, `milestones`, `tracks` and `attributes` are copied unchanged.
- `unpack()` throws a `RangeError` when an author index or a change points outside the tables.
- `mount()` checks the envelope before decoding: `schemaVersion` must be `1`, and `paths`, `authors` and `commits` must be arrays (empty arrays are valid). Otherwise it throws `TimelapseDataError` with paths `schemaVersion`, `paths`, `authors` or `commits`.

Example: two commits, the second renaming a file.

```json
{
  "format": "overdeck-timelapse-packed",
  "schemaVersion": 1,
  "paths": ["README.md", "src/a.ts", "src/b.ts"],
  "authors": ["Ada"],
  "commits": [
    [1768701324, 0, "9f2c…", [0, 4]],
    [3600, 0, "41be…", [6, 8]]
  ]
}
```

This unpacks to `A README.md` and `A src/a.ts` at `1768701324`, then `D src/a.ts` and `A src/b.ts` one hour later.
