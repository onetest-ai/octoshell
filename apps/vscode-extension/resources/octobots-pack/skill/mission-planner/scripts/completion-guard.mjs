// The mission done guard (pack v65): the record parser and the checks that set-status.js,
// gate-checks.mjs, gate-record.mjs, validate.js and doctor.js share. A pure module: nothing runs on
// import. It reads entities only through entity-io.mjs and test cases only through tc-io.mjs.
//
// Records live in a mission's `notes`. A record starts at a column-0 heading
// `## <heading> (<ISO-8601 UTC>)` and ends at the next column-0 `## ` line or the end of the notes.
// Among several records under one heading, the last record in the notes wins; the timestamp is for
// display. Lines inside a fenced code block (fences.mjs) are neither headings nor fields.
// A record is current when its Commit exists and the working tree and the index match it outside the
// board (`git diff --quiet [--cached] <commit> -- . ':(exclude,literal)<board>'`). Any git error
// means not current; `currencyIssue` names the reason. A missing git binary throws ENOGIT.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { childDirs, mapBoardStatus, readEntity, resolveEntityFile } from "./entity-io.mjs";
import { scanFences } from "./fences.mjs";
import { missionToken, parseFrontmatter, readTestsText } from "./tc-io.mjs";

export const HEADINGS = { gate: "Gate checks", completion: "Completion gate", override: "Completion gate overridden" };

const HERE = dirname(fileURLToPath(import.meta.url));
const COMMIT_RE = /^[0-9a-f]{40}$/;
const LEGACY_HEAD_RE = /^##\s+(?:Mission[- ])?completion gate\b/i;
const LEGACY_GREEN_RE = /^##\s+(?:Mission[- ])?completion gate\b.*\bGREEN\b/i;
// `not green` anywhere, or the first "green" negated ("RED (not yet green)"); "GREEN, was not yet green" is green.
const NOT_GREEN_RE = /overridden|GREEN\?|not green|^(?:(?!\bgreen\b).)*\bnot\s+(?:\w+\s+){1,2}green\b/i;
const headRe = (heading) => new RegExp(`^## ${escapeRe(heading)} \\((\\d{4}-\\d{2}-\\d{2}T[\\d:]+Z)\\)[ \\t]*$`);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The notes' lines in order, minus fenced code blocks and their fence lines. */
const outsideFences = (notes) => scanFences(notes).lines.filter((l) => l.where === "outside").map((l) => l.line);

/**
 * `notes` with `record` appended after a blank line. A fence still open at the end of the notes is closed
 * first, so a record a script writes is never hidden inside one. Every script that appends a record or an
 * override to notes goes through here.
 */
export function appendRecord(notes, record) {
  let old = notes ?? "";
  if (!old) return record;
  const { open } = scanFences(old);
  if (open) old += `${old.endsWith("\n") ? "" : "\n"}${open}`;
  return `${old}${old.endsWith("\n") ? "\n" : "\n\n"}${record}`;
}

/** Fold a `Key: value` line into `fields` (first one wins). */
function addField(fields, text) {
  const f = /^([A-Za-z]+):[ \t]?(.*)$/.exec(text);
  if (!f) return;
  const key = f[1].toLowerCase();
  if (!(key in fields)) fields[key] = f[2].trim();
}

/** Every record under `heading`, in notes order: `{ at, fields, lines }`. */
function recordsOf(notes, heading) {
  const head = headRe(heading);
  const out = [];
  let cur = null;
  for (const line of outsideFences(notes)) {
    if (line.startsWith("## ")) {
      const m = head.exec(line);
      cur = m ? { at: m[1], fields: {}, lines: [] } : null;
      if (cur) out.push(cur);
      continue;
    }
    if (!cur) continue;
    const text = line.trimEnd();
    cur.lines.push(text);
    addField(cur.fields, text);
  }
  return out;
}

/** The last record under `heading` in the notes, or null. Field keys are the lowercased line keys. */
export function latestRecord(notes, heading) {
  return recordsOf(notes, heading).at(-1) ?? null;
}

/** True when the notes hold a `## Completion gate overridden (<ISO>)` record. */
export function hasOverride(notes) {
  return recordsOf(notes, HEADINGS.override).length > 0;
}

// ── git ──────────────────────────────────────────────────────────────────────────

const gitOut = (repoRoot, args) =>
  execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const real = (p) => {
  try { return realpathSync(p); } catch { return resolve(p); }
};

/** The toplevel of the git repository holding `dir`, or null. Throws code ENOGIT when git cannot be started. */
export function repoRootOf(dir) {
  try {
    const top = gitOut(dir, ["rev-parse", "--show-toplevel"]).trim();
    return top || null;
  } catch (err) {
    if (err?.code === "ENOENT") throw Object.assign(new Error("git was not found on PATH"), { code: "ENOGIT" });
    return null;
  }
}

/**
 * The board folder, relative to `repoRoot`, `/`-separated: the nearest ancestor of `missionDir` named
 * `.octobots`, else (a board made with `add-campaign.js --root <dir>`) the folder the mission path's
 * shape names, since a mission lives at `<board>/campaigns/<campaign>/missions/<mission>`.
 */
export function boardRelPath(repoRoot, missionDir) {
  const start = real(missionDir);
  let d = start;
  while (basename(d) !== ".octobots") {
    const up = dirname(d);
    if (up === d) {
      d = resolve(start, "..", "..", "..", "..");
      break;
    }
    d = up;
  }
  return relative(real(repoRoot), d).split(sep).join("/") || ".";
}

// `literal`: a board folder whose name holds `*`, `?` or `[` must exclude only itself.
const boardPathspec = (repoRoot, missionDir) => `:(exclude,literal)${boardRelPath(repoRoot, missionDir)}`;

/** The tracked changes outside the board, as `git status --porcelain` lines. Throws on a git error. */
export function trackedChanges(repoRoot, missionDir) {
  const out = gitOut(repoRoot, ["status", "--porcelain", "--untracked-files=no", "--", ".", boardPathspec(repoRoot, missionDir)]);
  return out.split("\n").filter((l) => l.trim() !== "");
}

/** Why a record with `commit` is not current, or null when it is. */
export function currencyIssue(repoRoot, commit, missionDir) {
  if (!COMMIT_RE.test(String(commit ?? ""))) return "its Commit line is missing or is not a full 40-hex commit id";
  try {
    gitOut(repoRoot, ["cat-file", "-e", `${commit}^{commit}`]);
  } catch {
    return `its commit ${commit.slice(0, 12)} is not in this repository (a shallow clone, or rewritten history)`;
  }
  try {
    if (trackedChanges(repoRoot, missionDir).length > 0) {
      return "there are uncommitted tracked changes outside the board (commit the mission's own changes; set aside any that are not the mission's)";
    }
    const spec = boardPathspec(repoRoot, missionDir);
    gitOut(repoRoot, ["diff", "--quiet", commit, "--", ".", spec]);
    gitOut(repoRoot, ["diff", "--cached", "--quiet", commit, "--", ".", spec]);
    return null;
  } catch {
    return "the code changed since its commit";
  }
}

/** True when `commit` exists and the working tree and index outside the board match it. */
export const isCurrent = (repoRoot, commit, missionDir) => currencyIssue(repoRoot, commit, missionDir) === null;

/** The full HEAD commit of `repoRoot`. Throws on a git error. */
export function headCommit(repoRoot) {
  return gitOut(repoRoot, ["rev-parse", "HEAD"]).trim();
}

/** The workspace's installed mission-planner scripts when they hold gate-checks.mjs, else this module's folder. */
export function scriptsDir(repoRoot) {
  if (repoRoot) {
    const installed = join(repoRoot, ".claude", "skills", "mission-planner", "scripts");
    if (existsSync(join(installed, "gate-checks.mjs"))) return installed;
  }
  return HERE;
}

// ── the checks ───────────────────────────────────────────────────────────────────

const quote = (p) => (/[^\w@%+=:,./-]/.test(p) ? `'${p.replace(/'/g, "'\\''")}'` : p);
const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

/** The tasks (yaml only) whose status is neither done nor cancelled, as `"<name>" (<status>)`. */
function unfinishedTasks(missionDir) {
  const out = [];
  const tasksDir = join(missionDir, "tasks");
  for (const slug of childDirs(tasksDir).sort()) {
    const res = resolveEntityFile(join(tasksDir, slug), ["task"]);
    if (!res || res.format !== "yaml") continue; // a legacy task.md keeps its status on the parent's board line
    let name = slug;
    let status;
    try {
      const t = readEntity(res.file, res.format);
      name = t.name || slug;
      status = t.status;
    } catch {
      out.push(`"${slug}" (unreadable task.yaml)`);
      continue;
    }
    const mapped = mapBoardStatus(status ?? "");
    if (mapped !== "done" && mapped !== "cancelled") out.push(`"${name}" (${status ?? "no status"})`);
  }
  return out;
}

/**
 * Why the mission's test cases do not allow done (`{ message, next }`), or null when they do. Each campaign
 * folder's `tests/m<n>/` is checked. An absent folder holds no tests; one that cannot be read is a problem.
 */
function testsIssue(campaignDirs, name, scripts) {
  const token = missionToken(name);
  if (!token) return null;
  const failed = [];
  const unreadable = [];
  for (const campaignDir of campaignDirs) {
    const dir = join(campaignDir, "tests", token.folder);
    let entries;
    try {
      entries = readdirSync(dir);
    } catch (e) {
      if (e?.code !== "ENOENT") unreadable.push({ dir, why: String(e?.message ?? e).split("\n")[0] });
      continue;
    }
    for (const file of entries.filter((e) => /^TC-.*\.md$/.test(e)).sort()) {
      if (!isFile(join(dir, file))) continue;
      const fm = parseFrontmatter(readTestsText(join(dir, file)) ?? "");
      const status = fm.ok && typeof fm.data.status === "string" ? fm.data.status : "no status";
      if (status !== "pass") failed.push(`${file} (${status})`);
    }
  }
  if (!failed.length && !unreadable.length) return null;
  return {
    message: [
      ...(failed.length ? [`${failed.length} test case(s) not passed: ${failed.join(", ")}`] : []),
      ...unreadable.map((u) => `cannot read ${u.dir}: ${u.why}`),
    ].join("; "),
    next: [
      ...(failed.length ? [`run them, then record each with node ${quote(join(scripts, "set-test-status.js"))} <tc-file> pass`] : []),
      ...unreadable.map((u) => `make ${quote(u.dir)} a readable folder`),
    ].join("; "),
  };
}

/**
 * The campaign folders `given` belongs to: the one of the path as given and the one of its real path
 * (they differ when the mission or its `missions/` folder is a symlink), once when they are the same.
 */
function campaignDirsOf(given) {
  const up = (p) => resolve(p, "..", "..");
  const asGiven = up(given);
  const ofReal = up(real(given));
  return real(asGiven) === real(ofReal) ? [ofReal] : [asGiven, ofReal];
}

/** Why the latest Gate checks record does not allow done, or null when it does. */
function gateChecksIssue(notes, repoRoot, missionDir) {
  const r = latestRecord(notes, HEADINGS.gate);
  if (!r) return "no Gate checks record in the mission notes";
  if (r.fields.verdict !== "green") return `the latest Gate checks record (${r.at}) is ${r.fields.verdict || "missing its Verdict"}, not green`;
  const stale = currencyIssue(repoRoot, r.fields.commit, missionDir);
  return stale ? `the latest Gate checks record (${r.at}) is not current: ${stale}` : null;
}

/** Why the latest Completion gate record does not allow done (`{ message, human? }`), or null when it does. */
function completionIssue(notes, repoRoot, missionDir, criteriaCount) {
  const r = latestRecord(notes, HEADINGS.completion);
  if (!r) return { message: "no Completion gate record in the mission notes" };
  if (r.fields.verdict === "pending-human") return { message: "a human must check: move the mission to awaiting approval", human: true };
  const issues = [];
  if (r.fields.verdict !== "green") issues.push(`its Verdict is ${r.fields.verdict || "missing"}, not green`);
  const qa = /^(\d+)\s*\/\s*(\d+)\b/.exec(r.fields.qa ?? "");
  if (!qa) issues.push("it has no QA: <n>/<m> line");
  else if (Number(qa[1]) !== criteriaCount || Number(qa[2]) !== criteriaCount) {
    issues.push(`its QA line reads ${qa[1]}/${qa[2]}, but the mission has ${criteriaCount} acceptance criteria`);
  }
  const review = /^stillOpen=(\d+)$/.exec(r.fields.review ?? "");
  if (!review) issues.push("it has no Review: stillOpen=<k> line");
  else if (Number(review[1]) !== 0) issues.push(`its Review line reads stillOpen=${review[1]}`);
  const stale = currencyIssue(repoRoot, r.fields.commit, missionDir);
  if (stale) issues.push(`it is not current: ${stale}`);
  return issues.length ? { message: `the latest Completion gate record (${r.at}): ${issues.join("; ")}` } : null;
}

/**
 * Why `missionDir` may not be set done: `[{ check, message, next? }]`, empty when done is allowed.
 * `fields` are the mission's entity fields (readEntity). All checks are evaluated and reported
 * together; outside git, the two record checks are replaced by one `git` problem. Throws when a check
 * cannot run at all (say, `tasks` is not a folder).
 */
export function doneProblems({ missionDir: given, fields, campaignDir }) {
  const missionDir = real(given);
  const campaignDirs = campaignDir ? [campaignDir] : campaignDirsOf(given);
  campaignDir ??= join(missionDir, "..", "..");
  const problems = [];
  let repoRoot = null;
  let noGit = false;
  try {
    repoRoot = repoRootOf(missionDir);
  } catch (e) {
    if (e?.code !== "ENOGIT") throw e;
    noGit = true;
  }
  const scripts = scriptsDir(repoRoot);
  const md = quote(missionDir);
  const notes = fields.notes ?? "";
  const criteria = Array.isArray(fields.acceptanceCriteria) ? fields.acceptanceCriteria : [];

  const tasks = unfinishedTasks(missionDir);
  if (tasks.length) {
    problems.push({
      check: "tasks",
      message: `${tasks.length} task(s) not done or cancelled: ${tasks.join(", ")}`,
      next: `finish each task, then node ${quote(join(scripts, "set-status.js"))} ${md} "<task title>" done (or cancelled)`,
    });
  }

  // The checks below read the folder the mission is in; a symlinked file belongs to another folder.
  const file = resolveEntityFile(given, ["mission"])?.file;
  if (file && lstatSync(file).isSymbolicLink()) {
    problems.push({
      check: "file",
      message: `${file} is a symlink, so its tasks, tests and code cannot be checked from here`,
      next: `set the status in the mission's own folder, ${quote(dirname(real(file)))}`,
    });
  }

  const blank = criteria.filter((c) => !String(c.text ?? "").trim()).length;
  if (blank) {
    problems.push({
      check: "criteria",
      message: `${blank} of ${criteria.length} acceptance criteria have no text`,
      next: "write or remove each one (the mission view, or loadEntity/dumpEntity in entity-io.mjs), then run the gate",
    });
  }
  const unticked = criteria.filter((c) => !c.done).length;
  if (criteria.length === 0) {
    problems.push({
      check: "criteria",
      message: "the mission has no acceptance criteria",
      next: `add them with node ${quote(join(scripts, "set-criterion.js"))} ${md} add "<criterion>", then run the gate`,
    });
  } else if (unticked) {
    problems.push({
      check: "criteria",
      message: `${unticked} of ${criteria.length} acceptance criteria not ticked`,
      next: `after QA verifies each one, tick it with node ${quote(join(scripts, "set-criterion.js"))} ${md} check <n>`,
    });
  }

  const tests = testsIssue(campaignDirs, fields.name, scripts);
  if (tests) problems.push({ check: "tests", ...tests });

  if (noGit) {
    problems.push({ check: "git", message: "git was not found on PATH: the guard cannot check the records; install git, or use --force=<reason>" });
    return problems;
  }
  if (!repoRoot) {
    problems.push({ check: "git", message: "not a git repository: the guard cannot check the records; use --force=<reason>" });
    return problems;
  }

  const gate = gateChecksIssue(notes, repoRoot, missionDir);
  if (gate) {
    problems.push({ check: "gate-checks", message: gate, next: `node ${quote(join(scripts, "gate-checks.mjs"))} ${md}` });
  }

  const completion = completionIssue(notes, repoRoot, missionDir, criteria.length);
  if (completion) {
    const gateRecord = quote(join(scripts, "gate-record.mjs"));
    const m = criteria.length;
    problems.push({
      check: "completion-gate",
      message: completion.message,
      next: completion.human
        ? `move the mission to awaiting approval: node ${quote(join(scripts, "set-status.js"))} ${quote(campaignDir)} ${quote(String(fields.name ?? "<mission title>"))} awaiting approval; after the person's check, node ${gateRecord} ${md} --verdict green --qa ${m}/${m} --still-open 0 --note "human check: <who>, <what was checked>"`
        : `run the mission-completion-gate skill (phases 2-3), then node ${gateRecord} ${md} --verdict <green|red|pending-human> --qa <n>/<m> --still-open <k>`,
    });
  }
  return problems;
}

/** The completion events in notes order, each `"green"`, `"red"` or `"override"`. */
function completionEvents(notes) {
  const events = [];
  const completion = headRe(HEADINGS.completion);
  const override = headRe(HEADINGS.override);
  let open = null; // a new-format record still collecting its Verdict
  for (const line of outsideFences(notes)) {
    if (line.startsWith("## ")) {
      open = null;
      if (completion.test(line)) {
        open = { kind: "red", seen: false };
        events.push(open);
      } else if (override.test(line)) {
        events.push({ kind: "override" });
      } else if (LEGACY_GREEN_RE.test(line) && !NOT_GREEN_RE.test(line)) {
        events.push({ kind: "green" });
      } else if (LEGACY_HEAD_RE.test(line) && (/\b(RED|FAIL\w*)\b/i.test(line) || NOT_GREEN_RE.test(line))) {
        events.push({ kind: "red" });
      }
      continue;
    }
    if (open && !open.seen) {
      const f = {};
      addField(f, line.trimEnd());
      if ("verdict" in f) {
        open.seen = true;
        open.kind = f.verdict === "green" ? "green" : "red";
      }
    }
  }
  return events;
}

/**
 * A warning for a done mission whose last completion event in the notes is neither green nor an
 * override: a new-format record, a legacy `## Completion gate … GREEN` heading, or an override.
 */
export function atRestWarning(fields) {
  if (mapBoardStatus(fields?.status ?? "") !== "done") return null;
  const last = completionEvents(fields.notes ?? "").at(-1);
  if (last && last.kind !== "red") return null;
  return `mission "${fields.name ?? ""}" is done but has no green Completion gate record; run the mission-completion-gate skill, or record why with set-status.js --force=<reason>`;
}
