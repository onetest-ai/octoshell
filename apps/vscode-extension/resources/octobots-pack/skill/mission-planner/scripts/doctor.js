#!/usr/bin/env node
// Octobots doctor — check that this workspace is configured the way the pack expects.
//
//   node .claude/skills/mission-planner/scripts/doctor.js [--root <dir>] [--json]
//
// Exits 0 when everything is fine or only NOTEs remain, 1 when any FAIL is reported. Warnings do
// not fail the run: a workspace that deliberately declined hooks or the status line is healthy.
//
// The config-dir check reports where Claude Code writes this project's transcripts, which is the
// root the tokenomics collector reads: $CLAUDE_CONFIG_DIR/projects/<slug>, else ~/.claude/projects/<slug>
// (<slug> is the main checkout's absolute path with every non-alphanumeric character as "-"). The
// default is healthy: the collector reads only this project's own slugs (its worktrees' too), so a shared
// ~/.claude does not mix repos. This must be run from a real shell, because CLAUDE_CONFIG_DIR is an
// environment variable.

import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { findLegacyWorkflowFolders, isCampaignDir, NO_LONGER_READ } from "./legacy-workflows.mjs";
import { atRestWarning } from "./completion-guard.mjs";
import { readEntity, resolveEntityFile } from "./entity-io.mjs";
import { fileReconciledFrom, parseSkillMarker } from "./skill-marker.mjs";
import { parseTestLanes } from "./lanes.mjs";
import { loadStartChecks } from "./start-checks.mjs";
import { readPending, readRegularFile, MALFORMED_PENDING_NOTE, MALFORMED_PENDING_FIX, STALE_PENDING_FIX, stalePendingNote } from "./pending-io.mjs";

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const ROOT = resolve(flag("--root") ?? process.cwd());
const JSON_OUT = argv.includes("--json");

const findings = [];
const ok = (area, msg) => findings.push({ level: "ok", area, msg });
const warn = (area, msg, fix) => findings.push({ level: "warn", area, msg, fix });
const fail = (area, msg, fix) => findings.push({ level: "fail", area, msg, fix });
const note = (area, msg) => findings.push({ level: "note", area, msg });

const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

// ── 1. Transcript root (CLAUDE_CONFIG_DIR) ──────────────────────────────────────────────────
// Transcripts live under the MAIN checkout's slug, so a worktree is unwound first: through git, else by
// path. Same rule as tokenomics/checkouts.mjs, which is not installed beside this script.
function mainRoot() {
  const WT = /(?:^|[\\/])(?:\.claude[\\/]worktrees|\.worktrees)(?:[\\/]|$)/;
  const unwind = (dir) => { const m = dir.match(WT); return m && m.index > 0 ? dir.slice(0, m.index) : dir; };
  const byPath = unwind(ROOT);
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
    const git = (...a) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000, env });
    const [top, dir, common] = git("rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir").split("\n");
    const sub = relative(realpathSync(top), realpathSync(ROOT));
    if (realpathSync(resolve(ROOT, common)) === realpathSync(dir)) {
      const tail = sub.match(WT) ? sub.slice(sub.match(WT).index) : "";
      if (!tail) return ROOT;
      return ROOT.endsWith(tail) ? ROOT.slice(0, -tail.length).replace(/[\\/]$/, "") : join(top, sub.slice(0, -tail.length));
    }
    const first = git("worktree", "list", "--porcelain").split("\n")[0].slice("worktree ".length);
    if (!existsSync(join(first, ".git"))) return ROOT;
    const main = join(first, sub);
    return existsSync(byPath) && existsSync(main) && realpathSync(byPath) === realpathSync(main) ? byPath : main;
  } catch { /* no git, or not a repository */ }
  return byPath;
}
const MAIN_ROOT = mainRoot();
const SLUG = MAIN_ROOT.replace(/[^A-Za-z0-9]/g, "-");
const ccd = process.env.CLAUDE_CONFIG_DIR;
if (!ccd) {
  ok("config-dir", `CLAUDE_CONFIG_DIR is not set — transcripts are read from ~/.claude/projects/${SLUG}`);
} else {
  ok("config-dir", `CLAUDE_CONFIG_DIR is set — transcripts are read from ${join(ccd, "projects", SLUG)}`);
}

// ── 2. Pack payload ──────────────────────────────────────────────────────────────────────────
const SKILLS = ["mission-planner", "mission-execution", "mission-completion-gate", "knowledge-explorer", "octobots-doctor"];
const markerOf = (text) => { const m = String(text).match(/^(?:\/\/|#)\s*octobots-pack-version:\s*(\d+)\s*$/m); return m ? Number(m[1]) : null; };

// What the installer recorded about local changes (pending.json), read before the skills are
// compared: a skill it is reconciling or was told to keep is not expected to match the pack.
const pending = readPending(ROOT);
const record = pending.state === "ok" ? pending.record : null;
// A stale record (older than the installed pack) still names the local forks: they stay out of the
// version comparison, labelled stale, while the record itself is reported below.
const named = pending.state === "ok" || pending.state === "stale" ? pending.record : null;
const staleTag = pending.state === "stale" ? ", stale record" : "";
const pendingSkills = new Set(named ? named.skills.map((s) => s.skill) : []);
const keptSkills = new Set(named ? named.kept.map((k) => k.skill) : []);

// Version agreement uses the pack's one marker rule (skill-marker.mjs). Only a plain integer
// version takes part; pending, kept, reconciled (`<N>+local`) and newer skills are excluded and
// reported by state in one line instead.
const primer = join(ROOT, ".octobots", "hooks", "primer.mjs");
// Read only as small regular files: a FIFO or a symlink to a device must not hang the doctor.
const readSmall = (p) => { try { return readRegularFile(p); } catch { return null; } };
const primerText = existsSync(primer) ? readSmall(primer) ?? "" : "";
const primerVersion = markerOf(primerText);
// Why a pack file (by its pending entry name) is not expected to match the pack's version, or null.
const fileState = (entry, text) =>
  pendingSkills.has(entry) ? "pending reconcile" : keptSkills.has(entry) ? "kept" : fileReconciledFrom(text) !== null ? "reconciled" : null;
const installed = [];
for (const s of SKILLS) {
  const p = join(ROOT, ".claude", "skills", s, "SKILL.md");
  if (!existsSync(p)) { fail("pack", `skill missing: ${s}`, 'run "Octobots: Install Octobots Pack"'); continue; }
  const text = readSmall(p);
  if (text === null) { fail("pack", `skill unreadable: ${s} (SKILL.md is not a readable regular file)`, 'run "Octobots: Install Octobots Pack"'); continue; }
  installed.push({ s, m: parseSkillMarker(text) });
}
// "Newer" is newer than the installed pack: the record's version, else primer.mjs's marker, which
// every install writes (pending.json exists only once a skill was changed locally, and the installer
// leaves a newer skill alone without recording it). With no record, a primer behind EVERY integer
// skill is itself the stale file, so nothing is called newer and the checks below report it.
let newerThan = record ? record.packVersion : primerVersion;
if (!record && newerThan !== null && !installed.some(({ m }) => m.kind === "integer" && m.n <= newerThan)) newerThan = null;
const skillVersions = new Map();
const excluded = [];
for (const { s, m } of installed) {
  if (pendingSkills.has(s)) excluded.push(`${s} (pending reconcile${staleTag})`);
  else if (keptSkills.has(s)) excluded.push(staleTag ? `${s} (kept${staleTag})` : `${s} (kept: ${m.label ?? "no version"})`);
  else if (newerThan !== null && m.n !== null && m.n > newerThan) excluded.push(`${s} (newer: ${m.label})`);
  else if (m.kind === "plus-local") excluded.push(`${s} (reconciled: ${m.label})`);
  else skillVersions.set(s, m.kind === "integer" ? m.n : null);
}
const versions = [...skillVersions.values()].filter((v) => v !== null);
const packVersion = versions.length ? Math.max(...versions) : (record ? record.packVersion : null);
if (versions.length && new Set(versions).size > 1) {
  fail("pack", `skills disagree on version: ${[...skillVersions].map(([k, v]) => `${k}=${v}`).join(", ")}`,
    'run "Octobots: Install Octobots Pack" to bring them to one version');
} else if (versions.length) {
  ok("pack", `${skillVersions.size} skills installed at v${packVersion}`);
}
if (excluded.length) note("pack", `not compared with the pack version: ${excluded.join(", ")}`);

// Pending reconciles (M7): the agent runs the octobots-doctor skill to merge them. Listed even when
// .octobots/doctor-acks.json acknowledges other findings — a pending reconcile is never acknowledgeable.
if (record && record.skills.length) {
  warn("pack", `pack reconcile pending: ${record.skills.map((s) => `${s.skill} (v${record.packVersion})`).join(", ")}`,
    "run the octobots-doctor skill");
} else if (pending.state === "malformed") {
  warn("pack", MALFORMED_PENDING_NOTE, MALFORMED_PENDING_FIX);
} else if (pending.state === "stale") {
  warn("pack", stalePendingNote(pending), STALE_PENDING_FIX);
}

if (!existsSync(primer)) fail("pack", "primer.mjs is missing", 'run "Octobots: Install Octobots Pack"');
else {
  const v = primerVersion;
  const state = fileState("hooks-primer-mjs", primerText);
  if (state) note("pack", `primer.mjs is not compared with the pack version (${state})`);
  else if (packVersion !== null && v !== packVersion) {
    fail("pack", `primer.mjs is v${v}, skills are v${packVersion}`, 'run "Octobots: Install Octobots Pack"');
  } else ok("pack", `primer.mjs v${v}`);
}

// ── 3. Hooks: registered, and NOT duplicated ─────────────────────────────────────────────────
const settingsPath = join(ROOT, ".claude", "settings.json");
const settings = existsSync(settingsPath) ? readJson(settingsPath) : {};
if (existsSync(settingsPath) && settings === null) {
  fail("settings", `.claude/settings.json is not valid JSON — nothing below could be checked`, "fix the JSON by hand");
}
const hooks = (settings && settings.hooks) || {};
const OUR_SCRIPTS = [".octobots/hooks/primer.mjs", ".octobots/hooks/work-log.mjs", ".octobots/hooks/dispatch-on-main.mjs"];
const RETIRED_SCRIPTS = [".octobots/hooks/mission-gate.mjs"];
const retiredFound = new Set();
const dupes = [];
let ourHookCount = 0;
for (const [event, entries] of Object.entries(hooks)) {
  if (!Array.isArray(entries)) {
    fail("hooks", `malformed ${event} configuration: expected an event array`, "fix .claude/settings.json");
    continue;
  }
  const seen = new Map();
  for (const e of entries) {
    if (!Array.isArray(e?.hooks)) {
      fail("hooks", `malformed ${event} configuration: expected a nested hooks array`, "fix .claude/settings.json");
      continue;
    }
    for (const h of e.hooks) {
      if (!h || typeof h !== "object") {
        fail("hooks", `malformed ${event} configuration: expected a hook object`, "fix .claude/settings.json");
        continue;
      }
      const retired = RETIRED_SCRIPTS.find((s) => String(h.command ?? "").includes(s));
      if (retired) { retiredFound.add(`${event} ${retired}`); continue; }
      const script = OUR_SCRIPTS.find((s) => String(h.command ?? "").includes(s));
      if (!script) continue;
      ourHookCount++;
      const key = `${event}:${script}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
  }
  for (const [key, n] of seen) if (n > 1) dupes.push(`${key} x${n}`);
}
if (dupes.length) {
  fail("hooks", `duplicate hook registrations — each fires ${dupes.length > 1 ? "multiple times" : "twice"} per event:\n    ${dupes.join("\n    ")}`,
    'run "Octobots: Install Octobots Pack" with a current Octobots extension — the de-duplication is in the installer, so an older extension will re-create the pair');
} else if (ourHookCount === 0) {
  note("hooks", "no Octobots hooks registered — they are opt-in, so this is only a problem if you wanted them");
} else {
  ok("hooks", `${ourHookCount} hook registration(s), no duplicates`);
}

// The installer keeps the retired reminder while the workspace's own set-status.js has no done guard.
let setStatusText = null;
try { setStatusText = readFileSync(join(ROOT, ".claude", "skills", "mission-planner", "scripts", "set-status.js"), "utf8"); } catch { /* absent */ }
const unguarded = setStatusText !== null && !/^import\b[^;]*\bdoneProblems\b[^;]*completion-guard\.mjs/m.test(setStatusText);
for (const r of retiredFound) {
  if (unguarded && existsSync(join(ROOT, ...r.split(" ").at(-1).split("/")))) warn("hooks", `${r} is kept because this workspace's set-status.js has no done guard: a mission can be marked done with no checks`, "reconcile set-status.js (octobots-doctor skill), then reinstall the pack");
  else warn("hooks", `${r} is a retired hook, registered but no longer shipped`, "reinstall the pack");
}

// Warn even for an opt-out: this diagnostic names the adoption step without failing the doctor.
const dispatchPath = ".octobots/hooks/dispatch-on-main.mjs";
const dispatchRegistered = Array.isArray(hooks.PreToolUse) && hooks.PreToolUse.some((entry) =>
  Array.isArray(entry?.hooks) && entry.hooks.some((h) => String(h?.command ?? "").includes(dispatchPath)));
if (!dispatchRegistered) warn("hooks", `PreToolUse Agent|Task missing: ${dispatchPath}`,
  'run "Octobots: Install Octobots Pack" and enable hooks (owner: octoshell octobots-hooks.ts)');

// ── 4. Status line ───────────────────────────────────────────────────────────────────────────
const slScript = join(ROOT, ".octobots", "statusline.sh");
const sl = settings && settings.statusLine;
const slOurs = typeof sl?.command === "string" && sl.command.includes(".octobots/statusline.sh");
if (!sl?.command) {
  note("statusline", "no status line configured — optional");
} else if (!slOurs) {
  note("statusline", `a non-Octobots status line is configured; left alone: ${String(sl.command).slice(0, 60)}`);
} else if (!existsSync(slScript)) {
  fail("statusline", "settings point at .octobots/statusline.sh but the script is missing",
    'run "Octobots: Install Octobots Pack"');
} else {
  const text = readSmall(slScript);
  const v = markerOf(text ?? "");
  const state = fileState("statusline-statusline-sh", text ?? "");
  if (state) note("statusline", `statusline.sh is not compared with the pack version (${state})`);
  else if (text === null) warn("statusline", "statusline.sh is not a readable regular file", 'run "Octobots: Install Octobots Pack"');
  else if (packVersion !== null && v !== packVersion) warn("statusline", `statusline.sh is v${v}, pack is v${packVersion}`, 'run "Octobots: Install Octobots Pack"');
  else ok("statusline", `installed and registered (v${v})`);
  if (String(sl.command).includes("/Users/") || /^[A-Za-z]:\\/.test(String(sl.command))) {
    fail("statusline", `the registration uses an ABSOLUTE path — it breaks on another machine or a fresh clone`,
      'reinstall so it is registered through ${CLAUDE_PROJECT_DIR}');
  }
  // The status line parses its payload with node, not jq — node is already required by every hook,
  // so there is no second system dependency to check for here. Kept as an explicit note rather than
  // deleted silently: an earlier build DID need jq, and a reader of an old doctor report deserves
  // to know the requirement went away rather than assume the check was dropped.
  try { execFileSync("node", ["--version"], { stdio: "ignore" }); }
  catch { fail("statusline", "`node` is not on PATH — the status line and every pack hook need it", "install Node.js"); }
}

// ── 5. Tokenomics + ccusage ──────────────────────────────────────────────────────────────────
if (!existsSync(join(ROOT, ".octobots", "tokenomics"))) {
  fail("tokenomics", "the tokenomics CLI is missing", 'run "Octobots: Install Octobots Pack"');
} else ok("tokenomics", "CLI installed");
// ccusage: the workspace's own copy first — that is the one the pack installs and the scripts use.
const localCcusage = join(ROOT, ".octobots", "tools", "node_modules", ".bin", "ccusage");
if (existsSync(localCcusage)) {
  ok("tokenomics", "ccusage installed in .octobots/tools (no npx resolution per call)");
} else {
  let onPath = false;
  try { execFileSync("ccusage", ["--version"], { stdio: "ignore" }); onPath = true; } catch { /* not on PATH */ }
  if (onPath) note("tokenomics", "ccusage is on PATH — usable, though the pack's own copy is what it installs");
  else warn("tokenomics",
    "ccusage is not installed for this workspace, so every usage call falls back to `npx` — which " +
      "re-resolves a platform-specific native package each time. Measured: 823ms per call against " +
      "29ms for an installed binary, and the usage wait loop makes up to fifteen calls.",
    'run "Octobots: Install Octobots Pack" and accept the tools step (installs once, ~340ms, into .octobots/tools)');
}

// ── 6. Board ─────────────────────────────────────────────────────────────────────────────────
const campaigns = join(ROOT, ".octobots", "campaigns");
if (!existsSync(campaigns)) note("board", "no .octobots/campaigns yet — nothing planned on this board");
else {
  const n = readdirSync(campaigns, { withFileTypes: true }).filter((e) => e.isDirectory()).length;
  ok("board", `${n} campaign(s)`);
  // Workflow support was removed in pack v57. These folders are ignored, never touched: warn only.
  const base = join(ROOT, ".octobots");
  const leftovers = readdirSync(campaigns, { withFileTypes: true })
    .filter((e) => e.isDirectory() && isCampaignDir(join(campaigns, e.name))) // a dir with no campaign.yaml/.md is no campaign
    .flatMap((e) => findLegacyWorkflowFolders(join(campaigns, e.name), base));
  if (leftovers.length) {
    warn("board",
      `${leftovers.length} leftover workflows/ folder(s), ${NO_LONGER_READ}: ${leftovers.join(", ")}`,
      "nothing to do — they are ignored and harmless, so you can leave them; to tidy up, move them aside by hand (the doctor never changes them)");
  }
  // A done mission with no Completion gate record at all (presence only; an unreadable mission.yaml is skipped).
  for (const c of readdirSync(campaigns, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const missions = join(campaigns, c.name, "missions");
    if (!existsSync(missions)) continue;
    for (const m of readdirSync(missions, { withFileTypes: true }).filter((e) => e.isDirectory())) {
      const dir = join(missions, m.name);
      let fields;
      try {
        const res = resolveEntityFile(dir, ["mission"]); // mission.yaml, else a legacy mission.md
        if (!res) continue;
        fields = readEntity(res.file, res.format);
      } catch { continue; } // an unreadable mission is skipped; the others still report
      const w = atRestWarning(fields);
      // The path (relative to .octobots, `/`-separated) leads, so the finding can be found on disk.
      if (w) warn("board", `${relative(join(ROOT, ".octobots"), dir).split(sep).join("/")}: ${w}`, "run the mission-completion-gate skill, or record why with set-status.js --force");
    }
  }
}

// ── 7. Test lanes ────────────────────────────────────────────────────────────────────────────
// Start checks (.octobots/start-checks.json): the same loader set-status.js uses, so the two agree on
// what is malformed. Only arguments that look like script paths are checked for existence; the rest
// (subcommands, placeholders, flags) are never guessed at.
{
  let config = null;
  try {
    config = loadStartChecks(ROOT);
  } catch (e) {
    fail("start-checks", String(e?.message ?? e).split("\n")[0], "fix the file or remove it");
  }
  if (config) {
    const scriptLike = (a) => !isAbsolute(a) && a.includes("/") && /\.(m?js|cjs|sh|py)$/.test(a) && !/\{[a-z]+\}/.test(a);
    let missing = 0;
    for (const c of config.checks) {
      for (const a of c.command.filter(scriptLike)) {
        if (!existsSync(join(ROOT, ...a.split("/")))) {
          missing++;
          warn("start-checks", `check "${c.name}" names ${a}, which does not exist in the workspace`, "install the tool the check runs, or fix the path in .octobots/start-checks.json");
        }
      }
    }
    const runsChecks = setStatusText !== null && /start-checks\.mjs/.test(setStatusText);
    if (setStatusText === null) {
      warn("start-checks", "this workspace's set-status.js is missing or unreadable: agents start work unchecked, only the status dropdown checks", 'run "Octobots: Install Octobots Pack"');
    } else if (!runsChecks) {
      warn("start-checks", "this workspace's set-status.js does not run start checks: agents start work unchecked, only the status dropdown checks", "reconcile set-status.js (octobots-doctor skill), then reinstall the pack");
    }
    if (!missing && runsChecks) ok("start-checks", `${config.checks.length} start check(s) declared in .octobots/start-checks.json`);
  }
}

// AGENTS.md § Test lanes declares the project's fast and coverage commands (the rules are in
// lanes.mjs). Always listed, even when .octobots/doctor-acks.json acknowledges the finding: only
// the SessionStart primer honours acknowledgements. The fix is the octobots-doctor skill, which
// proposes the section and writes it only with the user's OK.
{
  const MAX_AGENTS_BYTES = 1024 * 1024; // the primer reads AGENTS.md under the same bound
  const LANES_FIX = "run the octobots-doctor skill: it proposes a `## Test lanes` section from the project's documented commands and writes it only with your OK";
  const agentsPath = join(ROOT, "AGENTS.md");
  if (!existsSync(agentsPath)) {
    warn("lanes", "no AGENTS.md, so no `## Test lanes` section declaring `fast:` and `coverage:` commands", LANES_FIX);
  } else {
    let text = null;
    try { text = readRegularFile(agentsPath, { max: MAX_AGENTS_BYTES }); } catch { /* reported below */ }
    if (text === null) {
      warn("lanes", "AGENTS.md is not a readable regular file of at most 1 MiB, so its `## Test lanes` section could not be read", LANES_FIX);
    } else {
      const lanes = parseTestLanes(text);
      const missing = ["fast", "coverage"].filter((k) => lanes[k] === null);
      if (!lanes.section) warn("lanes", "AGENTS.md has no `## Test lanes` section declaring `fast:` and `coverage:` commands", LANES_FIX);
      else if (missing.length) warn("lanes", `AGENTS.md \`## Test lanes\` does not declare ${missing.map((k) => `${k}:`).join(" or ")}`, LANES_FIX);
      else ok("lanes", `AGENTS.md declares test lanes (fast: ${lanes.fast}; coverage: ${lanes.coverage})`);
    }
  }
}

// ── Report ───────────────────────────────────────────────────────────────────────────────────
const failed = findings.filter((f) => f.level === "fail");
if (JSON_OUT) {
  console.log(JSON.stringify({ root: ROOT, packVersion, findings, ok: failed.length === 0 }, null, 2));
} else {
  const icon = { ok: "  ok  ", warn: " warn ", fail: " FAIL ", note: " note " };
  console.log(`octobots doctor — ${ROOT}\n`);
  for (const f of findings) {
    console.log(`[${icon[f.level]}] ${f.area.padEnd(11)} ${f.msg}`);
    if (f.fix) console.log(`${" ".repeat(22)}fix: ${f.fix}`);
  }
  const w = findings.filter((f) => f.level === "warn").length;
  console.log(`\n${failed.length} failing, ${w} warning(s), ${findings.filter((f) => f.level === "ok").length} ok`);
}
process.exit(failed.length ? 1 : 0);
