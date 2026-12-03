# e2e-spec-gates

The four e2e spec gates `quality.yml` runs in its static gates job, as one
composite action, so a consumer can run the SAME scripts before it pushes
(FUT-6116). They were moved verbatim from the workflow's heredocs.

| `check` | script | refuses |
|---|---|---|
| `coverage` | `coverage.cjs` | a page folder (`page-file`) with no spec (`spec-suffix`) in its subtree; a spec under no page (unless `exempt-globs`); an `exceptions` entry that is gone or now has a spec |
| `coverage-ratchet` | `ratchet.sh coverage` | an `exceptions` file that grew since the merge base; a file touched under a still-listed segment |
| `content` | `content.cjs` | a spec with no interaction, no behavioural assertion, no assertion after an interaction in the same test, or fewer than `min-assertions` assertions |
| `content-ratchet` | `ratchet.sh content` | the same ratchet, by exact spec path |

Run locally, the scripts read the same environment the action sets:
`APP_DIRS`, `SPEC_SUFFIX`, `EXEMPT`, `EXCEPTIONS_FILE`, `PAGE_FILE`,
`MIN_ASSERT`, and for the ratchets `BASE_REF` (a branch on `origin`) with
`SKIP_FETCH=1` when the checkout already holds `origin/$BASE_REF`. Set every
variable the action passes: an unset `MIN_ASSERT` makes `content.cjs` fall back
to 3, while the action and `quality.yml` default to 2.

Tests: `node --test .github/actions/e2e-spec-gates/__tests__/*.test.mjs`.
