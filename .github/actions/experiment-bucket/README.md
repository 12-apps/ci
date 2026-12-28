# experiment-bucket

Puts a workflow run in a CI experiment's arm or in control, so an experiment is
measured against control **in the same days**, not a week before a change
against a week after it (future-pay FUT-5641).

- **Bucket:** the last digit of `github.run_id`. Run ids are large increasing
  integers, so each digit gets about a tenth of the runs; a re-run keeps its id
  and so its bucket.
- **Registry:** a JSON file in the consumer, read from its **default branch**
  through the contents API (a pull request cannot put itself into an
  experiment by editing it). `control` lists the digits never assigned
  (default `[0, 1]`); each experiment has a `name`, a `start`, an optional
  `end`, and an `allocation` history of `{ from, digits }` steps.
- **Time:** the run's `created_at` (read from the API) picks the allocation in
  force, so every attempt of a run is judged at the same moment.
- **Off:** names in the `off` input are control at once.
- **Only `pull_request` runs** are ever in an experiment.
- **Fails open:** a registry or API it cannot read, a malformed date, or a digit
  two experiments claim → control, with a reason in the log line and a warning.

## Groups

Ten digits run out. A **group** draws the same runs again, so experiments that
do not touch each other can share them (future-pay FUT-6297):

```json
{
  "groups": [
    { "name": "type-check", "slots": 5, "control": [0],
      "avoids": ["plans-on-medium"], "combinations": [["ts7", "warm-cache"]] }
  ],
  "experiments": [
    { "name": "ts7", "group": "type-check", "start": "2026-12-28T15:00:00-03:00", "end": null,
      "allocation": [ { "from": "2026-12-28T15:00:00-03:00", "slots": [1] } ] }
  ]
}
```

- **Slot:** the first 4 bytes of `sha256("<run id>:<group>")`, big endian,
  modulo `slots` (2 to 20). A re-run keeps it, and two groups are independent.
- **Who is drawn:** `pull_request` runs whose digit is not in the registry's
  `control`, nor held by an experiment the group `avoids`, even one switched off.
- **`crossed`** (optional, `true` or `false`, default `false`): `true` draws the
  `control` digits too (future-pay FUT-8949). Without it the group's arms are
  absent from the digit experiments' control, which biases their read on a job
  both touch. Slots, `avoids`, `combinations` and `off` work the same on every
  digit; a digit an `avoids` leaves out is still left out.
- **Control:** the group's `control` slots, never an experiment's, while the
  group has a live experiment. With none live the group gives no answer.
- **`combinations`:** the exact sets of experiments that may hold one slot
  together. Any other overlap is `invalid`, and nobody gets an arm.
- An experiment with a `group` never holds a digit.
- **Fails open:** a malformed group gives no answer, with a note in the reason.
  It never changes the digit answer. On a control digit only the crossed groups
  are read, so only their faults are noted there.

Each group answers `control`, `idle` (a slot nobody holds), `off` (its
experiment is switched off), `invalid`, or the experiments joined by `+`.
`control` and `idle` runs got no change from the group: a reader may compare
with both, but only over dates when the same slots were idle.

## Outcomes

An experiment may record what was decided and applied:

```json
{ "name": "ts7", "outcome": { "action": "kept", "at": "2027-01-15T12:00:00-03:00" } }
```

`action` is `kept` or `reverted`. Write it in the same commit that applies the
decision: then a tree that has one has the other, and a reader knows what a run
carried from its line, not from a date. A run made after that merge can still
have an older base.

- **Which file:** the same path at the run's own commit (`GITHUB_SHA`, which a
  re-run keeps), read through the contents API beside the other reads.
- **Printed, never used:** the draw and the outputs read the default branch
  alone. A pull request's own tree changes only the outcomes on its own line.
- **Left out:** a bad or duplicate name, or any other `action`, with a note. A
  file over 1,000,000 characters is not parsed at all.
- **Fails quietly:** if the read fails, the line has no outcomes. The reason is
  on a log line of its own, `experiment outcomes at this commit: …`, never a
  warning. A reader must take a line with no outcomes as "not known".

## Outputs and log line

- `experiment` (`''` for control) and `digit`: the digit draw alone. On a
  control digit `experiment` is always `''`, while `experiments` may name a
  crossed group's arm.
- `experiments`: every experiment the run is in, digit experiment first, then
  the groups' in registry order, as `,a,b,` (`''` for none). Test it with
  `contains(<output>, ',<name>,')`; the commas keep `a` from matching `a-b`.

Log line:
`ci-experiment run=<id> digit=<d> experiment=<name|control> reason="…"`, then,
only when the run's own tree records an outcome,
` outcomes="<name>:<action> <name>:<action>"`, then, only when a group answered,
` groups="<group>:<answer> <group>:<answer>"`. `groups` stays last, because
readers take it from the end of the line.
With `annotate: 'true'` (monorepo-static: `experiments-annotate: true`) the
same line is also a notice annotation on the job, so a reader takes a hundred
runs' buckets from one GraphQL query (`CheckRun.annotations`) instead of one
log download per run. Opt-in, off by default.

The consumer validates its own policy over the registry (when experiments may
start, how often a share may change); this action only applies it.

Tests: `node --test .github/actions/experiment-bucket/__tests__/*.test.mjs`.
