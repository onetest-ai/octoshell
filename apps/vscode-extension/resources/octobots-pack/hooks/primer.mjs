// octobots-pack-version: 69
// Shared Octobots session primer. Registered as a SessionStart/compaction hook in each backend
// (Claude/Copilot/Codex). Emits the routing primer as additionalContext in the calling backend's
// JSON shape, but ONLY in an Octobots repo. Self-gates on .octobots/ so it is inert elsewhere.
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const PRIMER = [
  "This repository is driven by **Octobots**. Work is organized as campaigns -> missions -> tasks,",
  "plus bugs - each a `<kind>.yaml` file (campaign.yaml/mission.yaml/task.yaml/bug.yaml) under",
  "`.octobots/`. Children are folder-derived: a parent NEVER lists its tasks/bugs, and status/role/",
  "severity live as fields in the child's own yaml. Editing those files (via the scripts in",
  "`.claude/skills/mission-planner/scripts/`) is how you drive the app; there is no API.",
  "- Create work and **file bugs on the board**, not only in GitHub/TMS or another external tracker.",
  "- External **Epic/Story/Task/Defect** map to **campaign/mission/task/bug** - import them onto the",
  "  board, and offer to mirror board items back out.",
  "- **Title missions/tasks as `<id> - name`**: a short hierarchical id then a descriptive name -",
  "  `M3 - Skills workspace`, `T3.1 - Add JWT validation`. A bare id (`T1`) is not a name. Ids are",
  "  `M<n>` for missions and `T<missionN>.<taskN>` for tasks. **Every task needs at least one",
  "  acceptance criterion** (set-criterion.js). Run `validate.js` on each board you create or edit",
  "  and FIX every problem before you finish.",
  "- **Keep statuses current** with set-status.js as you work: mark a task/bug `active` the moment you",
  "  start it and `done` as soon as its acceptance criteria pass - don't leave finished work in `draft`.",
  "- **Work in THIS repo checkout - never a git worktree or a second clone.** A worktree carries only",
  "  tracked files: no `.octobots/` board, no `.claude/` skills, no node_modules. Isolation comes from",
  "  **branches**: a mission is a feature branch, each task is a small PR into it, and the mission PR",
  "  goes feature-branch -> main once green. One tree, one branch at a time - never two writers at once.",
  "- For the full workflow, board anatomy, planning rules, and scripts, use the **mission-planner**",
  "  skill. To build a planned task through to a merged, verified PR, use **mission-execution**.",
].join("\n");

/**
 * Max size of `map.md`, in bytes, injected as raw session context.
 *
 * `map.md`'s own generation target (`packages/graph/src/config.ts`'s `budgetTokens`, default
 * 2000, estimated at ~4 bytes/token by the same `chars/4` estimator `render.ts` uses without
 * tiktoken — so ~8000 bytes) is a RENDERING target, not a limit: `--budget` is user-configurable
 * and a repo can raise it arbitrarily, or hand-edit the file afterwards. This cap is a SEPARATE,
 * primer-side defence independent of whatever `--budget` produced, so a workspace that raised its
 * budget never balloons the context injected on every SessionStart. Set to 4x the
 * default budget's byte estimate, rounded to a clean 32 KB: generous headroom for a moderately
 * raised `--budget`, still bounded.
 *
 * Named, not inlined, on purpose (T6.4 criterion 5): `test/octobots-primer.test.ts` parses this
 * exact declaration out of the source and drives every boundary case from the parsed value, so
 * inlining the literal at the comparison makes that suite fail by name rather than quietly
 * re-tuning the cap. Verified 2026-08-11 by planting that violation — the three cap tests failed
 * with "primer.mjs no longer declares `const MAP_MD_MAX_BYTES = <bytes>;`".
 */
const MAP_MD_MAX_BYTES = 32 * 1024; // 32 KB

// ---------------------------------------------------------------------------------------------
// Rules this script HAND-DUPLICATES from the extension host, and the guard that keeps them honest.
//
// This script ships standalone: it runs under bare `node` in someone else's workspace, with no
// node_modules and no TypeScript build step — the same constraint `entity-io.mjs` operates under —
// so it can import neither `@octoshell/graph` (mission criterion 4) nor the extension's own host
// modules. Every constant below is therefore a SECOND SPELLING of a rule that already exists in
// TypeScript, named here with its twin.
//
// Cross-referencing them in prose is not enough — that is how this campaign's duplicated rules
// drifted before. `test/octobots-primer.test.ts`'s "duplicated rules" suite imports the real
// TypeScript twins, drives ONE shared list of them, and asserts each appears verbatim in this
// script's emitted output. Rename `GRAPH_RELATIVE_PATH`, change `graphCommand`'s shape, move
// `artifactPath`, or retitle the `octoshell.installGraph` command, and that suite fails by name
// instead of this pointer quietly telling agents to run something that no longer exists.
// ---------------------------------------------------------------------------------------------

/** Twin of `octograph-install.ts`'s exported `GRAPH_RELATIVE_PATH`. */
const GRAPH_CLI_RELATIVE_PATH = ".claude/skills/graph/octograph.mjs";

/** Twin of `octograph.ts`'s `graphCommand("setup")` — the documented bare-`node` invocation. No
 *  `npx`, no network, no install at run time. Display-only here: this is text an agent reads, not
 *  a command this script ever spawns. */
const GRAPH_SETUP_COMMAND = `node ${GRAPH_CLI_RELATIVE_PATH} setup`;

/** Twin of the `octoshell.installGraph` command's `title` in `package.json` — the GUI route to the
 *  same thing, named so a person who would rather click than type can find it. */
const INSTALL_GRAPH_COMMAND_TITLE = "Octobots: Install Graph";

/**
 * Where octograph writes `map.md` for THIS workspace, as path segments — the ONE spelling in this
 * file, so the fs path and the displayed path can never disagree.
 *
 * Twin of `apps/vscode-extension/src/host/octograph.ts`'s `artifactPath` (its board-present
 * branch) joined with the `"map.md"` filename `packages/graph/src/cli.ts` writes. Both in turn
 * mirror `packages/graph/src/artifact.ts`'s `resolveOut`.
 *
 * TWO branches of `resolveOut` are deliberately NOT re-derived here, and neither is a claim this
 * makes:
 *  - the `.octograph` fallback for a boardless workspace is unreachable — the `.octobots`
 *    existence check above this function's only call site exits the process first. If that early
 *    exit is ever removed, this needs `artifactPath`'s two-branch check.
 *  - an `octograph.yaml` that sets `out:` wins over both defaults, exactly as `artifactPath`
 *    documents and `test/octograph.test.ts` pins. Honouring it would need a third spelling of
 *    `loadConfig`'s YAML read AND of its containment check, neither importable here. So this is
 *    the DEFAULT-LOCATION answer only, and {@link graphBlock}'s message says what it actually
 *    looked at rather than claiming a repo-wide "there is no map".
 */
const MAP_MD_SEGMENTS = [".octobots", "graph", "map.md"];

/** Forward-slashed regardless of OS — this is a path a person reads in a message, never one handed
 *  to a command. */
const MAP_MD_DISPLAY_PATH = MAP_MD_SEGMENTS.join("/");

function mapMdPath(projectDir) {
  return join(projectDir, ...MAP_MD_SEGMENTS);
}

/**
 * The additive architecture-map block, appended after `PRIMER`. Injects `map.md`'s content when
 * it exists and is under {@link MAP_MD_MAX_BYTES}; otherwise a ONE-LINE pointer naming the path —
 * in BOTH non-injecting cases (present-but-over-cap AND absent), never silence. Over the cap this
 * never reads or slices the file's content: a truncated architecture map reads as complete, which
 * is worse than none, so the only safe non-injecting output is a pointer that names where to read
 * it directly. A read failure (permission error, `map.md` replaced by a directory) and a zero-byte
 * file are both treated as absent — an "Architecture map:" heading over nothing is a claim with no
 * observation behind it, and "any read failure reads as absent" is `graphStatus`'s convention too.
 *
 * The absent-case message states ONLY what was observed: nothing readable at
 * {@link MAP_MD_DISPLAY_PATH}. It deliberately does not say "this repo has no architecture map" —
 * see {@link MAP_MD_SEGMENTS} on the `octograph.yaml` `out:` branch this does not resolve.
 */
function graphBlock(projectDir) {
  const path = mapMdPath(projectDir);
  const pointer =
    `No architecture map at \`${MAP_MD_DISPLAY_PATH}\` - run \`${GRAPH_SETUP_COMMAND}\` ` +
    `(${INSTALL_GRAPH_COMMAND_TITLE}) to build one there.`;

  let size;
  try {
    size = statSync(path).size;
  } catch {
    return pointer; // absent, or unreadable as a file at all
  }
  if (size > MAP_MD_MAX_BYTES) {
    return (
      `Architecture map at \`${MAP_MD_DISPLAY_PATH}\` exceeds ${MAP_MD_MAX_BYTES} bytes - read ` +
      `it directly instead of via session context.`
    );
  }
  if (size === 0) return pointer; // present but empty: nothing to inject, so do not announce one
  try {
    const body = readFileSync(path, "utf8");
    return `Architecture map (\`${MAP_MD_DISPLAY_PATH}\`):\n\n${body}`;
  } catch {
    return pointer; // existed for the stat, gone (or unreadable) by the time we read it
  }
}

// ---------------------------------------------------------------------------------------------
// The health line: ONE sentence group telling the agent to run the octobots-doctor skill while a
// finding it can act on exists (M7 AC6). File and environment reads only: no git, no network, no
// child process; it never throws, and it adds nothing when there is nothing to report.
//
// Two more HAND-DUPLICATED rules, each with a guard in test/ (see the block above for why):
//  - `readReconciles` is the primer's twin of `pack-updates.ts` and the pack's `pending-io.mjs`
//    (`parsePending`, strict about the same fields). `test/pending-io-parity.test.ts` drives every
//    case of `test/fixtures/pending-cases.json` through this script and asserts the skills it names
//    are the fixture's `expected.reconcile` and the folder its `packVersion`.
//  - `declaresTestLanes` is the primer's twin of `lanes.mjs`'s `parseTestLanes` (the rules are written
//    there, and the fence rule in `fences.mjs`). `test/octobots-primer.test.ts` drives every case of
//    `test/fixtures/lanes-cases.json` through this script, and
//    `packages/board/test/scripts-cli-scenarios.test.ts` drives the same cases through doctor.js, so
//    the two verdicts cannot drift apart.
//  - `listWorkflowDirs` is the primer's twin of `legacy-workflows.mjs`'s `findLegacyWorkflowFolders`,
//    counted per `workflows/` folder (the unit doctor-acks.json acknowledges). `test/octobots-primer.test.ts`
//    runs both over the same trees and asserts the same number.
// ---------------------------------------------------------------------------------------------

const HEALTH_HEAD = "Octobots health: run the octobots-doctor skill before or alongside the user's task.";

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v) => typeof v === "string" && v !== "";
const isInt = (v) => typeof v === "number" && Number.isInteger(v);
const SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/;
const STAGING_DIR = /^\.octobots\/pack-updates\/v(\d+)\/([a-z0-9][a-z0-9-]*)$/;
const BASE_SOURCES = ["reconciled-from", "workspace-git", "declared", "closest"];

function validReconcileEntry(v) {
  if (!isObj(v)) return false;
  const { skill, action, localVersion, localSha256, base, upstreamSha256, retired, dir } = v;
  if (typeof skill !== "string" || !SKILL_NAME.test(skill) || action !== "reconcile" || !isStr(localVersion) || !isStr(localSha256)) return false;
  if (!(upstreamSha256 === null || isStr(upstreamSha256)) || typeof retired !== "boolean" || !isStr(dir)) return false;
  const m = STAGING_DIR.exec(dir);
  if (m === null || m[2] !== skill) return false;
  if (base !== null && !(isObj(base) && isInt(base.version) && isStr(base.sha256) && BASE_SOURCES.includes(base.source))) return false;
  return true;
}

// pending.json and doctor-acks.json are user-editable and read at EVERY session start: only a regular
// file (not a symlink, so nothing outside .octobots/ is read through it; not a FIFO, whose read would
// block the session start) of at most MAX_READ bytes is read.
const MAX_READ = 256 * 1024;
function readSmallJson(file) {
  const st = lstatSync(file); // throws when absent
  if (!st.isFile() || st.size > MAX_READ) throw new Error(`${file}: not a small regular file`);
  return JSON.parse(readFileSync(file, "utf8"));
}

/**
 * The installed pack's version: the marker in the workspace's `.octobots/hooks/primer.mjs` (the same
 * rule as pending-io.mjs installedPackVersion), or null.
 */
function installedPackVersion(projectDir) {
  try {
    const file = join(projectDir, ".octobots", "hooks", "primer.mjs");
    const st = lstatSync(file);
    if (!st.isFile() || st.size > MAX_READ) return null;
    const m = readFileSync(file, "utf8").match(/^(?:\/\/|#)\s*octobots-pack-version:\s*(\d+)\s*$/m);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

/** `{packVersion, skills}` for the skills pending.json asks to reconcile, or null when it is not a well-formed record. */
function readReconciles(projectDir) {
  let raw;
  try {
    raw = readSmallJson(join(projectDir, ".octobots", "pack-updates", "pending.json"));
  } catch {
    return null; // absent, unreadable, too large, not a regular file or not JSON
  }
  if (!isObj(raw) || !isInt(raw.packVersion) || !Array.isArray(raw.skills) || !Array.isArray(raw.kept)) return null;
  const seen = new Set();
  for (const s of raw.skills) {
    if (!validReconcileEntry(s) || seen.has(s.skill)) return null;
    seen.add(s.skill);
  }
  for (const k of raw.kept) {
    if (!isObj(k) || typeof k.skill !== "string" || !SKILL_NAME.test(k.skill) || !isInt(k.packVersion) || !isStr(k.sha256) || seen.has(k.skill)) return null;
    seen.add(k.skill);
  }
  return { packVersion: raw.packVersion, skills: raw.skills.map((s) => s.skill) };
}

/**
 * The acknowledgements in `.octobots/doctor-acks.json`, `{acknowledged: [{finding, path, date}]}` (written
 * by the octobots-doctor skill when the user declines a finding); empty when it is absent or malformed.
 * The keys the primer matches (T7.6 writes exactly these):
 *   {finding: "workflows",  path: "campaigns/<c>/workflows" | "campaigns/<c>/missions/<m>/workflows"}
 *       one per declined workflows/ folder; `path` is relative to `.octobots/`, `/`-separated
 *   {finding: "config-dir", path: ".claude"}   any `path` (or none) acknowledges it
 *   {finding: "lanes", path: "AGENTS.md"}      any `path` (or none) acknowledges it
 * A pending reconcile is never acknowledgeable. `path` is compared after dropping a leading `./`,
 * trailing `/` and turning `\` into `/`; `date` is not read.
 */
function readAcks(projectDir) {
  try {
    const raw = readSmallJson(join(projectDir, ".octobots", "doctor-acks.json"));
    if (!isObj(raw) || !Array.isArray(raw.acknowledged)) return [];
    return raw.acknowledged
      .filter((a) => isObj(a) && typeof a.finding === "string")
      .map((a) => ({ finding: a.finding, path: typeof a.path === "string" ? a.path.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "") : null }));
  } catch {
    return [];
  }
}

// AGENTS.md is the project's own file, read at EVERY session start: only a regular file (a symlink to one
// is fine, AGENTS.md -> CLAUDE.md is common; a FIFO or /dev/zero is not, its read would block the
// session start) of at most 1 MiB is read. The finding holds exactly when doctor.js's `lanes` warning
// does: no AGENTS.md, one that is not such a file (never read), or one that declares no lanes.
const MAX_AGENTS_BYTES = 1024 * 1024;
const LANES_HEADING = /^##[ \t]+Test lanes[ \t]*$/i;
// The fence rule of scripts/fences.mjs, repeated here (this script runs without the scripts folder).
const FENCE_OPENER = /^ {0,3}((?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(?:(`{3,})[^`]*$|(~{3,}))/;
const FENCE_CLOSER = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/;
const LANES_DECLARATION = /^[ \t]*(?:[-*+][ \t]+)?(?:\*\*|__)?(fast|coverage)(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*(.*)$/i;

/** Whether `text` has a `## Test lanes` section that declares both `fast:` and `coverage:` (see lanes.mjs). */
function declaresTestLanes(text) {
  const found = { fast: false, coverage: false };
  let open = null; // the open fence: { run, inList }
  let inSection = false;
  for (const line of text.split(/\r?\n|\r$/)) {
    if (open) {
      const c = FENCE_CLOSER.exec(line);
      if (c && c[2][0] === open.run[0] && c[2].length >= open.run.length && (open.inList || /^ {0,3}$/.test(c[1]))) {
        open = null;
        continue;
      }
    } else {
      const o = FENCE_OPENER.exec(line);
      if (o) {
        open = { run: o[2] ?? o[3], inList: o[1] !== "" };
        continue;
      }
      if (inSection && /^#{1,2}[ \t]/.test(line)) inSection = false;
      if (LANES_HEADING.test(line)) { inSection = true; continue; }
    }
    const m = inSection ? LANES_DECLARATION.exec(line) : null;
    if (m && m[2].replace(/^[\s`]+|[\s`]+$/g, "") !== "") found[m[1].toLowerCase()] = true;
  }
  return found.fast && found.coverage;
}

/** True unless AGENTS.md is a regular file of at most 1 MiB that declares both test lanes. */
function lanesMissing(projectDir) {
  try {
    const file = join(projectDir, "AGENTS.md");
    const st = statSync(file); // throws when absent: no AGENTS.md declares no lanes
    if (!st.isFile() || st.size > MAX_AGENTS_BYTES) return true; // never read; doctor.js warns too
    return !declaresTestLanes(readFileSync(file, "utf8"));
  } catch {
    return true;
  }
}

const subdirs = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
};

/** The `workflows/` folders under each campaign and each of its missions, as `campaigns/...` paths relative to `.octobots/`. */
function listWorkflowDirs(projectDir) {
  const found = [];
  const campaigns = join(projectDir, ".octobots", "campaigns");
  const check = (rel) => {
    if (subdirs(join(projectDir, ".octobots", ...rel.split("/"))).includes("workflows")) found.push(`${rel}/workflows`);
  };
  for (const c of subdirs(campaigns)) {
    // a dir with no campaign.yaml/.md is no campaign to the board model (twin of isCampaignDir)
    if (!existsSync(join(campaigns, c, "campaign.yaml")) && !existsSync(join(campaigns, c, "campaign.md"))) continue;
    check(`campaigns/${c}`);
    for (const m of subdirs(join(campaigns, c, "missions"))) check(`campaigns/${c}/missions/${m}`);
  }
  return found;
}

/** The sentence group of the findings that hold and are not acknowledged, or "" when none does. */
function healthLine(projectDir) {
  try {
    const acks = readAcks(projectDir);
    const acked = (finding, path) => acks.some((a) => a.finding === finding && a.path === path);
    const sentences = [];

    const rec = readReconciles(projectDir); // a pending reconcile is never acknowledgeable
    // A record older than the installed pack is stale (pending-io.mjs readPending): the pack arrived
    // another way, say a git merge. The installer restages its reconciles; never delete it.
    const installed = rec ? installedPackVersion(projectDir) : null;
    if (rec && installed !== null && rec.packVersion < installed) {
      sentences.push(`Stale .octobots/pack-updates/pending.json (v${rec.packVersion}; the installed pack is v${installed}): run "Octobots: Install Octobots Pack" in this checkout to restage its reconciles.`);
    } else if (rec && rec.skills.length) {
      sentences.push(`Pending pack reconciles: ${rec.skills.join(", ")} (.octobots/pack-updates/v${rec.packVersion}/).`);
    }
    const leftover = listWorkflowDirs(projectDir).filter((p) => !acked("workflows", p));
    if (leftover.length) sentences.push(`Leftover workflows/ folders: ${leftover.length}.`);

    const ccd = process.env.CLAUDE_CONFIG_DIR;
    const projectConfig = resolve(projectDir, ".claude");
    if (ccd && resolve(ccd) === projectConfig && !acks.some((a) => a.finding === "config-dir")) {
      sentences.push(`CLAUDE_CONFIG_DIR is set to ${projectConfig}.`);
    }
    // Any `path` (or none) acknowledges the lanes finding, as for config-dir.
    if (!acks.some((a) => a.finding === "lanes") && lanesMissing(projectDir)) sentences.push("AGENTS.md declares no test lanes.");
    return sentences.length ? [HEALTH_HEAD, ...sentences].join(" ") : "";
  } catch {
    return ""; // a health check must never cost the session its primer
  }
}

function arg(name) {
  const i = process.argv.indexOf(name);
  const val = i >= 0 ? process.argv[i + 1] : undefined;
  return val !== undefined && !val.startsWith("-") ? val : undefined;
}

function eventName() {
  try {
    const raw = readFileSync(0, "utf8"); // hooks always pipe the event JSON on stdin
    const j = JSON.parse(raw);
    return j.hook_event_name ?? j.hookEventName ?? j.event ?? "SessionStart";
  } catch {
    return "SessionStart";
  }
}

const backend = arg("--backend") ?? "claude";
const projectDir = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();

if (!existsSync(join(projectDir, ".octobots"))) {
  process.exit(0); // inert outside an Octobots repo
}

const event = eventName();
// Claude Code accepts `hookSpecificOutput.additionalContext` only on some events; on any other
// (PreCompact, which older packs registered) it fails the hook with a validation error on every
// run. Stay silent there rather than break the host.
const CLAUDE_CONTEXT_EVENTS = new Set(["SessionStart", "UserPromptSubmit"]);
if (backend === "claude" && !CLAUDE_CONTEXT_EVENTS.has(event)) {
  process.exit(0);
}
// Additive: everything PRIMER carried before this mission is unchanged; the graph block is
// appended after it, separated by a blank line, never edited in.
const health = healthLine(projectDir);
const fullContext = `${PRIMER}\n\n${graphBlock(projectDir)}${health ? `\n\n${health}` : ""}`;
const payload =
  backend === "copilot"
    ? { additionalContext: fullContext }
    : { hookSpecificOutput: { hookEventName: event, additionalContext: fullContext } };

// Exit only once stdout has actually drained. Node's stdout is ASYNCHRONOUS when it is a pipe —
// which is exactly what a hook runner gives us — so `process.exit(0)` on the next line would
// discard whatever has not been flushed yet. That was harmless while the payload was the ~2 KB
// primer (well inside a pipe's buffer); this mission appends up to MAP_MD_MAX_BYTES on top of it,
// and a payload cut mid-flight is not a shorter primer, it is JSON the runner cannot parse, so the
// session silently gets NO context at all. The callback fires after the write completes.
process.stdout.write(JSON.stringify(payload), () => process.exit(0));
