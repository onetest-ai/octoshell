# Factory tokenomics

Measures what this factory actually costs to run: tokens, dollars, effort and
code output **per mission**, collected from Claude Code session transcripts and
rendered to a self-contained HTML report.

Output conforms to the EPAM *AI Factory Run Submission* schema v1.0 —
`stop: implementation`, `owner_group: dev`, one row per Octobots **mission**.

```
node .octobots/tokenomics/run.mjs                    # collect -> rollup -> render (idempotent, safe to re-run)
node .octobots/tokenomics/render.mjs                 # re-render report.html from runs.json only
node .octobots/tokenomics/update-prices.mjs          # refresh the cached price table (occasional; commit it)
node .octobots/tokenomics/selftest.mjs               # run the pipeline against a synthetic project
node .octobots/tokenomics/verify.mjs                 # cross-check totals against ccusage
node .octobots/tokenomics/backfill-worklog-sha.mjs   # fill merge SHAs deleted branches took with them
```

## Why it runs at the mission gate

Session transcripts are **not in git**, ~80 MB per
session, pruned without warning. Once they're gone a mission's cost is
unrecoverable. So the `mission-completion-gate` skill runs this at phase 4, and
`raw/segments.jsonl` is committed as the durable record. Collect early, report
later — never the other way round.

It is **non-blocking** by design. The gate is a correctness gate; analytics must
never fail a correct mission. `run.mjs` exits 0 even when a stage fails.

## Where transcripts come from

Claude Code writes transcripts to `~/.claude/projects/<slug>/<session-id>.jsonl`
(subagents under `<session-id>/subagents/`), **not** into the repo. `<slug>` is the
absolute project path with every non-alphanumeric character replaced by `-`
(`/Users/me/Dev/my_app` -> `-Users-me-Dev-my-app`). The collector computes the
slugs of the project's checkouts and reads **only those directories** under each root, so other
projects' transcripts are never scanned:

- the **main checkout**, found through git from any worktree, wherever the worktree lives (without
  git, a path under `.claude/worktrees/` or `.worktrees/` is unwound);
- every **worktree** git registers for the repository: a session started inside one has its own slug.
  Two paths can share a slug, so such a session counts only if the directory it records is that worktree;
- a **removed worktree** directly under `.worktrees/` or `.claude/worktrees/`. One removed from
  anywhere else leaves no proof of its repository and is not read.

A nested checkout or clone of another repository is its own project.

Roots, in priority order:

1. **Explicit override**: `--projects-dir <path>` or env `OCTOBOTS_TOKENOMICS_PROJECTS_DIR`
   (replaces step 2).
2. **`$CLAUDE_CONFIG_DIR/projects`** if set (Claude Code honours it), else **`~/.claude/projects`**.
3. **Legacy repo-local `<repo>/.claude/projects`**: always read *in addition* if it
   exists, so old snapshots are not lost.

A session found in more than one root is counted once (`segment_id` includes the
session id; the copy with more turns wins), so collecting is idempotent. A stored row
never shrinks: a transcript that was shortened or deleted keeps what was recorded. `selftest.mjs`
covers these rules with `HOME` and `CLAUDE_CONFIG_DIR` isolated, and `octobots doctor`
prints the root it expects.

## Codex sessions (second source)

`collect-codex.mjs` reads Codex CLI rollouts from `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`
(override: `--codex-dir` or env `OCTOBOTS_TOKENOMICS_CODEX_DIR`; also honours `$CODEX_HOME`) and merges one
segment per session x agent x branch into the same `raw/segments.jsonl`, tagged `"source": "codex"`
(Claude segments carry no `source` key). `run.mjs` runs it right after `collect.mjs`.

- **Which sessions.** Only this repo's: `session_meta.git.repository_url` matches the project's `origin`
  (`--repo owner/name` / env `OCTOBOTS_TOKENOMICS_CODEX_REPO` to override). Only when the session records no
  repository, or the project has no `origin`, does the session `cwd` decide: it must be inside the main checkout or
  one of its worktrees, and not in another repository's checkout nested there. All dates. Other repos are skipped.
- **Whitelist, never content.** Only ids, timestamps, `cwd`, branch, repository url, `agent_path`, model, effort
  and the token counters are read. Prompts, replies, instructions and tool output are never parsed or stored;
  `selftest.mjs` plants a sentinel in all of them and asserts it never reaches `segments.jsonl`.
- **Units.** Codex `input_tokens` includes the cached part and `output_tokens` includes reasoning. Segments store
  `input_tokens = input - cached`, `cache_read_input_tokens = cached`, `output_tokens` as reported (reasoning is a
  subset; `reasoning_output_tokens` is informational), so the rollup prices both sources with the same code.
  Per-response usage is the unit, deduped on `response_id`; a sub-agent rollout rolls up under its parent session.
- **Prices.** `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6.1-terra` (and siblings) are first-party rows in LiteLLM, so they
  are cached in `prices.json` like the Claude ones. `update-prices.mjs --family openai` refreshes only those rows,
  `--family claude` only the Claude ones, and no flag both; a refresh of one family leaves the other as cached.
  Upstream's above-272k-context tier is not kept (the Codex context window is smaller). An unpriced Codex model is
  reported like an unpriced Claude one (`WARNING unpriced models`).
- **In the output.** `runs.json` rows add `cost_by_source`, a `codex` block and gpt ids in `cost_by_model`, and
  `cost_api_equivalent_usd` includes Codex. Counters that describe the Claude side (`sessions`, `turns`,
  `subagent_dispatches`, `orchestrator_cost_pct`, `cache_read_share_pct`, `primary_model`) stay Claude-only. These
  keys exist only when there is Codex data, so a Claude-only run is byte-identical to before. The report adds a
  Claude / Codex split. Codex cost is **API-equivalent** (quota-priced in reality, not billed per token).
  `verify.mjs` subtracts Codex before comparing with ccusage, which reads Claude only.
- **KNOWN GAP: branch at session start only.** Codex stamps `git.branch` once, when the session starts, unlike
  Claude's per-record `gitBranch`. A session that switches branches, or that starts on `main` before the
  orchestrator cuts the task branch (e.g. a builder that runs with git writes off), is attributed to its start
  branch. Fallbacks, in order: a recognised mission branch; else, for
  `main`/no-branch/unmapped sessions, the mission whose delivery-ledger window (first `dispatched`/`first_commit`
  to the last non-planning event of the mission and its tasks, in `.agents/telemetry/delivery/events-*.jsonl`)
  contains the session midpoint, but only if exactly one window does; else unattributed (reported, never dropped).
  A window match lands at mission level (no task), and is counted in `codex.attribution.ledger_window`.
  The window's campaign is the part of the plan id before the `/`. Its mission is the one the event's `ref` names
  (`M1`, `T2.1`); if the ref names none, it is the plan id's `m<n>` (`<campaign>/m<n>` or `<campaign>/m<n>-run-<k>`,
  `n` may carry a letter, `m6b`). A `run-<k>` or `m1-m2` plan whose ref names no mission gives no window.
- **Reconciliation.** Checked exact per run (input including cache reads, and output) against a hand-kept
  per-run usage log in the project this collector came from; runs made without `--json` were missing from the
  hand-kept log, which is the gap this collector closes.
- **Compressed rollouts.** Codex compresses older rollouts to `.jsonl.zst`. Reading them needs Node 22.15+; an
  older Node skips them with one warning, and the stage still succeeds.

## The three stages

| Stage | Script | Input | Output |
|---|---|---|---|
| 1. Collect | `collect.mjs` | session transcripts (see below) | `raw/segments.jsonl` |
| 2. Rollup | `rollup.mjs` | segments + board + git + `gh` + `prices.json` | `runs.json` |
| 3. Render | `render.mjs` | `runs.json` **only** | `report.html` |

They are decoupled on purpose:

- **Collect** is pure derivation — no board, no git, no pricing. Records are keyed
  by `segment_id` and merged with what's on disk, so a re-run never loses a
  segment whose transcript has since been pruned.
- **Rollup** does all the joining and pricing. Costs are **recomputed from raw
  tokens on every run** under `prices.json` — token counts are canonical, dollars
  are derived and disposable. Refresh the price table and everything re-prices.
- **Render** never touches transcripts, so the report is reproducible from the
  committed `runs.json` alone — and works on any other factory's conformant file.

## How missions get their numbers

**Attribution is by branch name, then by what was recorded.** Every transcript record carries
`gitBranch`, and our branches already encode the work (`feat/edgeserver-auth-t4`,
`feat/edge-ops-ui-m9-t3`). The first step that hits wins:

1. A mission declares the branch (`tokenomics: branches:` in its `mission.yaml`).
2. The longest campaign slug in the branch plus an `-m<n>` token: that campaign's mission *n*. An
   `-m<n>` naming no mission falls through to the later steps.
3. That slug alone, when the campaign has exactly one mission.
4. The work log recorded this exact session on this exact branch against a task id that belongs to
   one mission. (The session alone never attributes a mission - it follows a session across
   branches.)
5. A campaign declares the branch (`tokenomics: branches:` in its `campaign.yaml`, a list or a
   comma string).
6. The longest campaign slug in the branch: a **campaign-level row**.
7. Otherwise it is unattributed.

**Branch discipline is what makes this work**; steps 1, 4 and 5 are the explicit overrides. A
campaign-level row (`work_item_level: "campaign"`) is spend that belongs to a campaign but to none
of its missions - its planning or hand-off branches. It sits in `runs.json` beside the mission rows,
so every total still adds up, and it is reported apart from them.

**Inside a mission, a task is credited the same way.** A segment goes to the last task its session
logged *in that mission* (a line from the segment's own branch first), else to the branch's `-t<n>`,
else it stays at mission level. The work log stores only a label such as `T2.1`, so a line belongs to
the mission of its branch's campaign that has that task on the board, else to the only mission on the
board that has it. A line that fits several missions, or none, is ignored. Work logged in other missions never moves a mission's task rows.

Work that maps to nothing (planning on `main`, detached `HEAD`) goes to the `unattributed` bucket -
reported, never dropped, and flagged in the report when it exceeds 10% of spend.

### Collect AFTER the mission PR exists

`net_loc`/`files_changed` are measured against the branch the mission was
actually cut from, and that base is resolved from the mission's **PR**
(`baseRefName`). With no PR to ask, the rollup falls back to `main` — which is
correct for a trunk-based mission and **wrong for a campaign on an integration
branch**, where it re-counts every previously-merged mission.

So the order at mission close is: **push -> open the PR -> `node .octobots/tokenomics/run.mjs`**.
Collecting before the PR exists inflates the row. It is not permanent damage —
`net_loc` is recomputed from git on every run, so re-running after the PR opens
corrects it (observed on edgeserver-microplus/M3: +10312/-73 across 90 files
before the PR, +2623/-72 across 28 after, matching the PR exactly).

### Derived automatically

`tokens{input,output,cache_read,cache_create}`, `tokens_by_model`, `primary_model`,
`models_used`, `turns`, `sessions`, `subagent_dispatches`, `orchestrator_cost_pct`,
`cache_read_share_pct`, `cost_api_equivalent_usd`, `net_loc`, `files_changed`,
`build_cost_usd`, `iterate_cost_usd`, `work_item_ref`, `parent_ref`, `work_item_brief`.

Two details that dominate correctness, both covered by `selftest.mjs`:

- **`requestId` dedupe.** Streaming re-emits the same `usage` payload across
  several records; without deduping, every token count roughly doubles.
- **Subagents are separate files**, and the tree is walked **recursively**. Plain
  Task subagents sit in `<session>/subagents/`; older runs nested Workflow-tool agents under
  `<session>/subagents/workflows/wf_<id>/`. Those runs drove missions through
  workflows, so the nested files are the large majority of their subagent work —
  a flat read finds ~10% of it and silently reports `orchestrator_cost_pct: 100`.

Code churn is reported as **`lines_added` / `lines_removed`** alongside `net_loc`
(their difference). Net alone hides the shape of the work: a 600-added/580-removed
refactor and a 20-line feature both report net 20, and a cleanup reports negative.
`net_loc` stays because it is the rubric's lane signal; the split is what makes it
readable.

`net_loc`/`files_changed` come from `git diff --numstat` against the merge-base,
excluding lock/vendored/generated files. When the branch was deleted after merge
the rollup falls back to the PR's own totals via `gh`. A mission spans several
branches — task PRs target the *mission* branch, the mission PR targets `main` —
so the rollup prefers the PR whose base is `main`. Taking whichever PR was found
first under-reports a mission to one task's worth of work, and summing them all
would double-count (task PRs are already contained in the mission PR). PR totals
are also **unfiltered**,
so a scaffold-heavy PR can read high. The row records which was used in
`_octobots.diff_source`.

### Task churn does not sum to mission churn

A mission spans several branches. Each **task** PR is measured against the
*mission* branch; the **mission** PR is the merged result against `main`. Rebases,
squashes, conflict resolution, review fixes and integration commits land only in
the mission PR, and a line written in one task and rewritten in another counts
twice across tasks but once in the mission. On this repo the task sum runs ~2.2x
the mission total.

Both figures are correct at their own level. We do **not** reconcile them —
doing so would mean inventing an allocation. `_octobots.task_churn_reconciles` is
`false` to make that explicit, and the mission-level bucket reports no churn of
its own (its branch *is* the mission branch, so attributing the mission PR there
would restate the whole mission inside its own task list).

Use task churn to compare tasks with each other, and mission churn for the
mission's `net_loc`. Do not add task rows up and expect the mission total.

### Must be authored — the one thing no pipeline can derive

Effort is the rubric's sizing key (§3.3 is Effort-anchored) and appears nowhere in
a transcript. **`mission-planner` now requires it on every mission and every
task** — see that skill's *Estimation* section for the rubric (Effort bands, the
6-dim complexity score, the implementation lane, and the ±1 / ≥2-band
reconciliation rule).

Declare it on the board **at planning time**, in a `## Tokenomics` block — on
`mission.md` for the mission, and on each `tasks/<slug>/task.md` for its tasks:

```markdown
## Tokenomics
effort_days: 3
size_tshirt: M
complexity_score: 18
self_size: L
maturity: production
branches: feat/edgeserver-auth, feat/edgeserver-auth-t4
```

Missing blocks are a NOTE from `rollup.mjs` and a data-quality finding in the
report — never a silent zero. Since the rollup also computes the lane signals
(`net_loc`, `files_changed`, `subagent_dispatches`), a declared `effort_days` makes
the rubric's own estimation-drift audit possible.

## Prices

`prices.json` is a **cached copy of [LiteLLM's model-price catalog](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json)**,
filtered to first-party Claude ids and stored **verbatim** — same field names,
same per-token units. There is no local price schema to drift out of sync, and
any number in it can be diffed straight against upstream.

```
node .octobots/tokenomics/update-prices.mjs           # refresh + report what moved
node .octobots/tokenomics/update-prices.mjs --check   # report drift, write nothing
```

Refresh it manually, occasionally, and commit the result. **The pipeline never
fetches** — that keeps collect/rollup/render offline, deterministic, and
reproducible: a run from six months ago re-prices identically unless someone
deliberately updates the table.

### Local additions: `prices.local.json`

A model upstream has not listed yet (a new release, a preview) would price at $0 and show up as
unpriced. Add it to **`prices.local.json`**, next to `prices.json`, in the same schema:

```json
{ "models": { "claude-opus-5-5": { "input_cost_per_token": 0.000004, "output_cost_per_token": 0.00002 } } }
```

- `rollup.mjs` reads both files from its own directory. **`prices.json` wins** where both name the
  same model, so a later upstream listing supersedes your hand-typed number.
- `update-prices.mjs` rewrites only `prices.json`; `prices.local.json` survives every refresh.
- Re-installing the pack never overwrites your `prices.local.json` (the pack ships a seed holding
  `claude-opus-5-5` and `claude-sonnet-5-5`, written once).
- The extension's own Tokenomics view does not read this file at runtime: it uses a table compiled in
  at build time, to which the build merges the pack's seed (`packages/tokenomics/scripts/update-prices.mjs`).
  A model you add only to a workspace is priced by `rollup.mjs`, not by the extension view.

Two things this gets right that a hand-maintained table did not:

- **Cache writes are priced per TTL.** A 5-minute cache write bills at 1.25× input,
  a 1-hour write at 2×. Our sessions use the 1-hour cache heavily, so collapsing
  the two materially misstates cost. The collector records the split from
  `usage.cache_creation.ephemeral_{5m,1h}_input_tokens`.
- **`cache_creation_input_tokens` is never priced directly** — it is the
  TTL-agnostic total of the same tokens, so pricing it alongside the split would
  double-count every cache write.

Where upstream omits a cache field, the documented multipliers apply (read 0.1×,
5m write 1.25×, 1h write 2× of input). A few legacy upstream entries report a
1-hour write *cheaper* than the 5-minute one, which cannot be right; the rollup
falls back to the documented 2× rather than importing a number known to be wrong.

## Cross-checking against ccusage

`ccusage` is a useful independent read on the same transcripts. `verify.mjs` runs it for you:

```
node .octobots/tokenomics/verify.mjs
```

It reads the collector's own transcript roots: `$CLAUDE_CONFIG_DIR/projects` (else
`~/.claude/projects`) plus the legacy repo-local `.claude/projects`, and under each only this
repo's slug directory. ccusage has no project filter, so `verify.mjs` stages each root that holds
this repo's slug directory for it (ccusage reads every project in that root) and keeps only the
sessions found in this repo's slug directories. It runs `ccusage session --json --offline` from the
workspace's installed copy (`.octobots/tools`), so no network is needed; `npx` is only the fallback
when that copy is absent. A missing or empty legacy root is fine. The cost line is compared only
while every collected session is still on disk; once Claude Code prunes a transcript, cost is shown
as `info` and the token lines stay gated. Do not point `CLAUDE_CONFIG_DIR` at `<repo>/.claude`
yourself: that is only the legacy root, and ccusage would then compare against a partial history.

Measured agreement on this repo's history:

| Field | Ours vs ccusage |
|---|---|
| `cache_read` | 100.2% |
| `cache_create` | 100.0% |
| total tokens | 100.02% |
| `input` | 84% — the gap is a Codex row ccusage includes and we don't (we read Claude transcripts only) |
| `output` | 50% — **ccusage double-counts; see below** |

**On output, we disagree deliberately.** ccusage's output total closely matches
`sum(usage.output_tokens) + sum(usage.iterations[].output_tokens)` over deduped
records. But `iterations` is a *per-attempt restatement of the same request*, not
additional generation — adding it to the top-level total counts the same tokens
twice. We count the top-level figure only. Cache reads dominate cost, so the
headline dollar figures still land close, but the output column should not be
expected to match.

If a future comparison diverges on *cache* or *total* tokens, suspect our
collector (a missed transcript location) before suspecting ccusage — that is
exactly how the `workflows/` gap above was found.

## Factory name: `factory.json`

The report and `runs.json` name the factory they describe (`factory_id`, `factory_name`). By default
that is the repository: `owner/repo` from the `origin` remote, or the main checkout's folder name when
there is no `origin`. To choose your own, create **`.octobots/tokenomics/factory.json`**:

```json
{ "factory_id": "acme-web", "factory_name": "Acme Web Factory" }
```

- Either field may be left out; it then keeps its default.
- A malformed file or value is ignored with a warning that names it.
- The pack does not ship this file, and re-installing the pack never changes yours. Commit it.
- Up to pack v64 every report carried one fixed factory ID. If something downstream groups reports by
  the old ID, set it here before the next run.

## Submitting

`runs.json` is the machine-readable submission and `report.html` the analytics
attachment. The `_octobots` key on each row is local diagnostics, not part of the
schema — strip it if a submission requires strict conformance.

Costs are **API-equivalent** (tokens × public list price), never billed amounts.
