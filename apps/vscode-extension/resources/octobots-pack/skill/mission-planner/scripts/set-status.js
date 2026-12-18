#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { dumpEntity, mapBoardStatus, readEntity, resolveEntityFile, resolveStatusTarget } from "./entity-io.mjs";
import { appendRecord, atRestWarning, doneProblems, HEADINGS } from "./completion-guard.mjs";
import { planReviewStatus } from "./plan-review.mjs";
import { readPending, workspaceRootOf } from "./pending-io.mjs";
import { entityContext, formatStartRefusal, loadStartChecks, overrideRecord, runStartChecks, warningLines } from "./start-checks.mjs";
import { worklogFile, worklogProjectDir } from "./worklog-path.mjs";

// Set an entity's status in its OWN `<kind>.yaml` — status is a field in the child's file, never a
// marker on a parent board line (children are folder-derived). Resolve the target by name within the
// given parent folder: the parent itself (campaign/mission self-status), or a child under
// missions/ | tasks/ | bugs/.
//
// Usage: set-status.js <parent-dir|entity.yaml> "<entity title>" <state>
//   <state>  draft | active | executing | awaiting approval | done | failed | cancelled
//
// A mission moves INTO executing (`active`, `in progress` and `running` map to it) only when a
// BA + tech-lead plan review is recorded in its notes or its campaign's notes (plan-review.mjs).
// Exit 3 = refused for that reason. `--force=<reason>` (any argv position) overrides and records
// `## Plan review overridden (<date>)` in the mission notes.
//
// A mission moves to `done` only when its tasks are finished, its acceptance criteria are ticked, its
// test cases passed, and the latest `## Gate checks` and `## Completion gate` records are green and
// current (completion-guard.mjs). Exit 3 = refused, naming the scripts to run. The same `--force=<reason>`
// overrides and records `## Completion gate overridden (<ISO>)` with the failed checks. A mission that
// is already done is left alone (with a warning on stderr when no green record exists); with --force
// and no green record, the override is recorded in its notes and the status stays done.
//
// A task, bug or mission moves INTO executing only when the workspace's start checks pass
// (`.octobots/start-checks.json` in the entity's own checkout; start-checks.mjs). No file, no checks.
// A failing check refuses with exit 3 and its output; an exit the config lists in warnExitCodes only
// prints `warning: start check ...` on stderr. A mission start runs plan review AND start checks, then
// refuses once listing every failure, so one `--force=<reason>` answers all of them. A forced run
// re-runs the checks and records `## Plan review overridden (...)` and/or `## Start check overridden
// (<ISO>)` for whatever fails then. If a check
// changed the entity's file meanwhile, nothing is written (exit 2): re-run. No other move is gated.
// Exit codes: 1 = no such entity, 2 = usage, an entity file that cannot be read, done checks that
// cannot run, a malformed start-checks.json, or an entity file changed while start checks ran (--force
// does not skip these), 3 = refused. A done refusal adds a note when pending.json lists a gate skill
// for reconcile.
const rawArgs = process.argv.slice(2);
let forceReason = null;
const positional = [];
for (const a of rawArgs) {
  if (a === "--force" || a.startsWith("--force=")) {
    forceReason = a.slice("--force=".length).replace(/\s+/g, " ").trim();
    if (!forceReason) {
      console.error("set-status: --force needs a reason: --force=<reason>");
      process.exit(2);
    }
    // The reason is written on its own line under the overridden heading. A reason starting with `#`
    // would put a column-0 `## Plan review (...)` line there, which plan-review.mjs reads as a (legacy)
    // review, so a later plain start would pass. Escape it: Markdown renders `\#` as `#`.
    if (forceReason.startsWith("#")) forceReason = `\\${forceReason}`;
  } else {
    positional.push(a);
  }
}
const [arg, rawTitle, ...stateParts] = positional;
const title = (rawTitle ?? "").trim();
const state = stateParts.join(" ").trim();
if (!arg || !title || !state) {
  console.error('usage: set-status.js <parent-dir|entity.yaml> "<entity title>" <state> [--force=<reason>]');
  console.error("  guarded moves (a mission start without a plan review, a start whose start checks fail, a mission done");
  console.error("  without a green current completion gate) refuse with exit 3; --force=<reason> overrides and is recorded");
  console.error("  state: draft | active | executing | awaiting approval | done | failed | cancelled");
  process.exit(2);
}

const mapped = mapBoardStatus(state);
if (!mapped) {
  console.error(`set-status: invalid state "${state}" (expected one of: draft, active, executing, awaiting approval, done, failed, cancelled)`);
  process.exit(2);
}
if (!existsSync(arg)) { console.error(`set-status: path not found: ${arg}`); process.exit(2); }

// Matching by title reads every candidate's file, so one that does not parse stops the search.
// Exit 1 means "no such entity"; a file we cannot read is a usage-level failure, exit 2.
let match;
try {
  match = resolveStatusTarget(arg, title);
} catch (e) {
  console.error(`set-status: cannot read ${e?.file ? e.file : `an entity file under ${arg}`}: ${String(e?.message ?? e).split("\n")[0]}`);
  process.exit(2);
}
if (!match) {
  console.error(`set-status: no entity named "${title}" found under ${arg} (self, missions/, tasks/, or bugs/)`);
  process.exit(1);
}

const resolved = resolveEntityFile(match.dir, [match.kind]);
let fields;
let bytesBefore;
try {
  bytesBefore = readFileSync(resolved.file);
  fields = readEntity(resolved.file, resolved.format);
} catch (e) {
  console.error(`set-status: cannot read ${resolved.file}: ${String(e?.message ?? e).split("\n")[0]}`);
  process.exit(2);
}
// The before-state as the board shows it (BoardModel's resolveStatus): a hand-written `awaiting approval`
// or `Done` is the canonical `awaitingApproval` / `done`, so `Done` -> done is no transition, and the
// printed `from` never contains a space the hooks' parser would have to guess around.
const from = mapBoardStatus(fields.status ?? "") ?? "draft";
if (from === mapped) {
  // Already there: write nothing (same bytes), except one case below. The PostToolUse hooks read the
  // `unchanged` line to tell a re-run from a real transition.
  console.log(`set status of "${title}" to ${mapped} (already)`);
  if (match.kind === "mission" && mapped === "done") {
    const warning = atRestWarning(fields);
    if (warning && forceReason !== null) {
      // A mission closed with no green Completion gate record (say, before the gate existed): record
      // why, as the at-rest warning asks. The status stays done; only the notes change.
      const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
      const note = `## ${HEADINGS.override} (${at})\n${forceReason}\nFailed: at rest: no green Completion gate record`;
      fields.notes = appendRecord(fields.notes, note);
      writeFileSync(join(match.dir, `${match.kind}.yaml`), dumpEntity(match.kind, fields), "utf8");
      console.log(`completion gate override recorded in the notes of "${title}" (status unchanged)`);
    } else if (warning) {
      console.error(`warning: ${warning}`);
    }
  }
  console.log(`octobots: status ${match.kind} ${JSON.stringify(title)} unchanged (${mapped})`);
  process.exit(0);
}
// Start checks: load the config first, so a malformed file stops every start (exit 2, --force or not).
const startMove = mapped === "executing" && ["task", "bug", "mission"].includes(match.kind);
const startRoot = startMove ? workspaceRootOf(match.dir) : null;
let startConfig = null;
if (startRoot) {
  try {
    startConfig = loadStartChecks(startRoot);
  } catch (e) {
    console.error(`set-status: ${String(e?.message ?? e).split("\n")[0]}`);
    console.error("Fix the file or remove it; --force does not skip a malformed start-checks.json.");
    process.exit(2);
  }
}
let reviewRefusal = null;
if (match.kind === "mission" && mapped === "executing") {
  const campaignDir = join(match.dir, "..", "..");
  const campaignFile = resolveEntityFile(campaignDir, ["campaign"]);
  // An unreadable campaign file holds no review we can see. It must not crash the script: an
  // uncaught throw exits 1, and exit 1 means "no such entity".
  let campaignNotes = "";
  let campaignError = null;
  try {
    campaignNotes = campaignFile ? readEntity(campaignFile.file, campaignFile.format).notes : "";
  } catch (e) {
    campaignError = `${campaignFile.file}: ${String(e.message).split("\n")[0]}`;
  }
  const review = planReviewStatus(fields.notes, campaignNotes);
  if (review.ok) {
    if (review.legacy) {
      console.error(`warning: legacy plan review "${review.heading}" (${review.where} notes) has no Reviewers:/Verdict: lines; accepted`);
    }
    console.log(`plan review: "${review.heading}" in the ${review.where} notes${review.where === "campaign" ? " (a campaign record covers every mission in the campaign)" : ""}`);
  } else if (forceReason === null) {
    reviewRefusal = reviewRefusalLines(review.candidates, campaignError);
  } else {
    const day = new Date().toISOString().slice(0, 10);
    const note = `## Plan review overridden (${day})\n${forceReason}`;
    fields.notes = appendRecord(fields.notes, note);
    console.log(`plan review overridden with --force; recorded in the notes of "${title}"`);
  }
}
let startResults = [];
if (startConfig) {
  // A mission file above the entity that cannot be read must not quietly blank {mission}: exit 2.
  let vars;
  try {
    vars = entityContext(match.dir, match.kind, title);
  } catch (e) {
    console.error(`set-status: cannot read ${e?.file ?? `the board above ${match.dir}`}: ${String(e?.message ?? e).split("\n")[0]}`);
    process.exit(2);
  }
  startResults = runStartChecks({ root: startRoot, kind: match.kind, vars, checks: startConfig.checks });
  for (const w of warningLines(startResults)) console.error(w);
}
const startFailed = startResults.filter((r) => r.outcome === "fail");
if (forceReason === null && (reviewRefusal || startFailed.length)) {
  const lines = reviewRefusal ?? [`set-status: refusing to move "${title}" into executing: a start check failed.`];
  if (startFailed.length) {
    if (reviewRefusal) lines.push(`set-status: start checks failed too (.octobots/start-checks.json):`);
    lines.push(...formatStartRefusal(startFailed), "To start anyway, re-run with --force=<reason>; the reason is recorded in the notes.");
  }
  console.error(lines.join("\n"));
  process.exit(3);
}
if (startFailed.length) {
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  fields.notes = appendRecord(fields.notes, overrideRecord(forceReason, startFailed, at));
  console.log(`start checks overridden with --force; recorded in the notes of "${title}"`);
}
if (match.kind === "mission" && mapped === "done") {
  // Checks that cannot run at all are neither "no such entity" (an uncaught throw exits 1) nor a refusal
  // that --force may override: exit 2, whatever the flags.
  let problems;
  try {
    problems = doneProblems({ missionDir: match.dir, fields });
  } catch (e) {
    console.error(`set-status: cannot check ${match.dir}: ${String(e?.message ?? e).split("\n")[0]}`);
    process.exit(2);
  }
  if (problems.length) {
    if (forceReason === null) refuseDone(problems);
    const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const failed = problems.map((p) => `Failed: ${p.check}: ${p.message}`).join("\n");
    const note = `## ${HEADINGS.override} (${at})\n${forceReason}\n${failed}`;
    fields.notes = appendRecord(fields.notes, note);
    console.log(`completion guard overridden with --force; recorded in the notes of "${title}"`);
  }
}
fields.status = mapped;
// A check may itself edit the board (a hook, a sync). Never overwrite what changed while checks ran.
if (startResults.length && !sameBytes(resolved.file, bytesBefore)) {
  console.error(`set-status: ${resolved.file} changed while the start checks ran; re-run`);
  process.exit(2);
}
writeFileSync(join(match.dir, `${match.kind}.yaml`), dumpEntity(match.kind, fields), "utf8");
console.log(`set status of "${title}" to ${mapped}`);
// Machine-readable, one per call: the hooks (hooks/status-flip.mjs) act only on a line like this.
console.log(`octobots: status ${match.kind} ${JSON.stringify(title)} ${from} -> ${mapped}`);
recordWorklog();

/**
 * Append the tokenomics work-log line for a real task or mission start/finish: which Claude Code session
 * did which task (`.octobots/tokenomics/worklog.jsonl`). This script performs the transition, so it is
 * the one place that knows the target for certain; the PostToolUse hook (work-log.mjs) can only guess it
 * from the command text and sees nothing when the call passes its arguments through shell variables.
 * The session comes from CLAUDE_CODE_SESSION_ID. Without one nothing is written (the hook still can).
 * Analytics must never fail a status change.
 */
function recordWorklog() {
  try {
    const session = process.env.CLAUDE_CODE_SESSION_ID;
    const requested = state.toLowerCase();
    if (!session || !["active", "done"].includes(requested)) return;
    // Only a task or a mission is logged, and the id is read for that kind only: a bug titled
    // "T2.10 review nits" or "M2 gate review nits" is a bug, not that task or mission.
    const taskId = match.kind === "task" ? (title.match(/^(T\d+[a-z]?\.\d+)(?![A-Za-z0-9])/)?.[1] ?? null) : null;
    const missionId = match.kind === "mission" ? (title.match(/^(M\d+[a-z]?)(?![A-Za-z0-9])/)?.[1] ?? null) : null;
    if (!taskId && !missionId) return;
    // The file is the session's project dir's, the same rule the work-log hook uses (worklog-path.mjs).
    // It self-gates on `.octobots/` there, like the hook. The branch is the board's own checkout's.
    if (!existsSync(join(worklogProjectDir(), ".octobots"))) return;
    const abs = resolve(arg);
    const at = abs.indexOf(`${sep}.octobots${sep}`);
    let branch = null;
    try {
      if (at !== -1) branch = execFileSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: abs.slice(0, at), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      // Detached HEAD or not a git repo: the session id alone still links the work.
    }
    const file = worklogFile();
    mkdirSync(dirname(file), { recursive: true });
    const target = taskId ? { task: taskId } : { mission: missionId };
    appendFileSync(file, JSON.stringify({ session_id: session, ...target, state: requested, branch, at: new Date().toISOString() }) + "\n");
  } catch {
    // Never fail the status change over analytics.
  }
}

/** True when `file` still holds exactly `bytes`; a file that is gone or unreadable has changed. */
function sameBytes(file, bytes) {
  try {
    return readFileSync(file).equals(bytes);
  } catch {
    return false;
  }
}

/** Why a mission start has no approving plan review, and how to fix or override it: refusal lines. */
function reviewRefusalLines(candidates, campaignError) {
  // (a) no `## Plan review (...)` section at all; (b) sections exist but none satisfies the rule.
  // Keep this wording and the record template identical to packages/board/src/write.ts (planReviewRefusal).
  const reason = candidates.length === 0 ? "no plan review is recorded" : "a plan review is recorded but does not approve the start";
  const lines = [`set-status: refusing to move "${title}" into executing: ${reason}.`];
  if (campaignError) lines.push(`  the campaign notes could not be read (${campaignError})`);
  if (candidates.length === 0) {
    lines.push("  no `## Plan review (...)` heading in the mission notes or the campaign notes");
  } else {
    for (const c of candidates) lines.push(`  ${c.where} notes: "${c.heading}": ${c.missing.join("; ")}`);
  }
  lines.push(
    "To record a review, write the record below into the mission notes or the campaign notes with entity-io.mjs",
    "(loadEntity/dumpEntity; see mission-planner SKILL.md, Plan review), never by editing the YAML text.",
    "Fill the placeholders and keep one verdict. The lines between the markers start in column 0:",
    "--- record template (paste into the mission or campaign notes) ---",
    "## Plan review (<names or roles>, <date>)",
    "Reviewers: ba (<name>), tech-lead (<name>)",
    "Verdict: approved | approved with nits",
    "--- end of record template ---",
    "To start without one, re-run with --force=<reason>; the reason is recorded in the mission notes.",
  );
  return lines;
}

/** Print why the mission may not be marked done, and which scripts to run (never a record template), then exit 3. */
function refuseDone(problems) {
  const lines = [`set-status: refusing to mark "${title}" done:`];
  for (const p of problems) lines.push(`  ${p.check}: ${p.message}`);
  const nexts = [...new Set(problems.map((p) => p.next).filter(Boolean))];
  if (nexts.length) lines.push("Next:", ...nexts.map((n) => `  ${n}`));
  if (gateSkillPendingReconcile()) lines.push("Note: the gate skill is pending a pack reconcile: run the octobots-doctor skill first");
  lines.push("To override: --force=<reason> (recorded in the mission notes)");
  console.error(lines.join("\n"));
  process.exit(3);
}

/** True when pending.json lists a gate-related skill for reconcile. Any unreadable state counts as no. */
function gateSkillPendingReconcile() {
  try {
    const root = workspaceRootOf(match.dir);
    if (!root) return false;
    const pending = readPending(root);
    // A stale record counts too: the skill it names may still be a local fork (pending-io.mjs readPending).
    return (pending.state === "ok" || pending.state === "stale") && pending.record.skills.some((s) => ["mission-planner", "mission-execution", "mission-completion-gate"].includes(s.skill));
  } catch {
    return false;
  }
}
