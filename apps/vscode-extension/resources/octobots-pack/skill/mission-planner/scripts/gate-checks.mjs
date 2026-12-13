#!/usr/bin/env node
import { existsSync, lstatSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dumpEntity, readEntity, resolveEntityFile } from "./entity-io.mjs";
import { appendRecord, boardRelPath, headCommit, HEADINGS, repoRootOf, trackedChanges } from "./completion-guard.mjs";
import { coverageLane } from "./lanes.mjs";
import { readRegularFile } from "./pending-io.mjs";

// Run the mechanical part of the mission completion gate (the coverage lane from AGENTS.md
// § Test lanes, then the parked-test scan) and write the `## Gate checks (<ISO>)` record into the
// mission's notes. This script is the only writer of that record. The write is the last step, so a
// run killed before it writes nothing.
//
// Usage: gate-checks.mjs <mission-dir|mission.yaml>
// Exit codes: 0 green, 1 red, 2 usage or an unreadable mission, 3 refused (not a git repository, git
// missing, or tracked changes outside the board).
const USAGE = "usage: gate-checks.mjs <mission-dir|mission.yaml>";
const usage = (msg, showUsage = true) => {
  if (msg) console.error(`gate-checks: ${msg}`);
  if (showUsage) console.error(USAGE);
  process.exit(2);
};
const refuse = (msg) => {
  console.error(`gate-checks: refusing: ${msg}`);
  process.exit(3);
};

const args = process.argv.slice(2);
if (args.length !== 1 || args[0].startsWith("-")) usage("expected exactly one mission path");
const [arg] = args;
if (!existsSync(arg)) usage(`path not found: ${arg}`);
const resolved = resolveEntityFile(arg, ["mission"]);
if (!resolved) usage(`no mission found at ${arg}`);
const missionDir = dirname(resolved.file);

// The mission is read before anything runs, and again at write time: a broken or deleted one exits 2.
const readMission = () => {
  try {
    return readEntity(resolved.file, resolved.format);
  } catch (e) {
    usage(`cannot read ${resolved.file}: ${String(e?.message ?? e).split("\n")[0]}`, false);
  }
};
readMission();

let repoRoot;
try {
  repoRoot = repoRootOf(missionDir);
} catch (e) {
  if (e?.code !== "ENOGIT") throw e;
  refuse("git was not found on PATH; install git, or use set-status.js --force=<reason> instead");
}
if (!repoRoot) refuse("the mission is not in a git repository, so the record cannot name a commit; use set-status.js --force=<reason> instead");
let commit;
try {
  const dirty = trackedChanges(repoRoot, missionDir);
  if (dirty.length) {
    refuse(`tracked changes outside the board; commit or stash your changes first, a record taken now could never be current:\n${dirty.map((l) => `  ${l}`).join("\n")}`);
  }
  commit = headCommit(repoRoot);
} catch (e) {
  refuse(`git failed: ${String(e.message).split("\n")[0]}`);
}

// The lane: the `coverage` command of the AGENTS.md beside the board, else of the one at the repo root (a
// workspace can be a subfolder of the repository), run in that file's folder. AGENTS.md that declares no
// lanes skips it with a warning; lanes that are declared but cannot run (a <placeholder>, no coverage
// line, a hidden heading), or a file that cannot be read, make the record red.
let command = null;
let problem = null;
let laneDir = repoRoot;
const board = boardRelPath(repoRoot, missionDir);
for (const dir of new Set([...(board === "." ? [] : [dirname(join(repoRoot, board))]), repoRoot])) {
  const file = join(dir, "AGENTS.md");
  try {
    ({ command, problem } = coverageLane(readRegularFile(file, { max: 1024 * 1024 })));
  } catch {
    // Absent is no declaration; anything else there (a FIFO, a broken link, a huge file) may hold one.
    if (lstatSync(file, { throwIfNoEntry: false })) problem = "AGENTS.md is not a readable regular file of at most 1 MiB";
  }
  if (command !== null || problem) {
    laneDir = dir;
    break;
  }
}
let exit = "skipped";
if (command === null) {
  if (problem) console.error(`gate-checks: red: the coverage lane in ${join(laneDir, "AGENTS.md")} § Test lanes cannot run: ${problem}`);
  else console.error("gate-checks: warning: no coverage lane in AGENTS.md § Test lanes; running the parked-test scan only");
} else {
  const lane = spawnSync("sh", ["-c", command], { cwd: laneDir, stdio: "inherit" });
  exit = String(lane.status ?? (lane.signal ? `signal ${lane.signal}` : "error"));
}

// The parked-test scan, from the sibling mission-execution skill.
const scan = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mission-execution", "scripts", "scan-parked.js");
let parked = "error";
let parkedNote = "";
const s = spawnSync(process.execPath, [scan, "--json", "--root", repoRoot], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
if (s.status === 0 || s.status === 1) {
  try {
    const unsigned = JSON.parse(s.stdout).unsigned;
    if (Array.isArray(unsigned)) parked = `${unsigned.length} unsigned`;
  } catch {
    // unparseable output stays "error"
  }
}
if (parked === "error") {
  // One line of plain text: it sits after the fixed "Note: scan-parked: " prefix, so it cannot open a heading or a field.
  const firstLine = String(s.stderr ?? "").split(/\r?\n/).map((l) => l.replace(/[\x00-\x1f\x7f]+/g, " ").trim()).find(Boolean);
  const why = s.error ? (s.error.code === "ENOBUFS" ? "more than 64 MiB of output" : "could not start") : s.signal ? `signal ${s.signal}` : `exit ${s.status}`;
  parkedNote = (firstLine ?? why).slice(0, 300);
  console.error(`gate-checks: scan-parked: ${parkedNote}`);
}

let green = problem === null && (command === null || exit === "0") && parked === "0 unsigned";
let moved = false;
try {
  moved = headCommit(repoRoot) !== commit || trackedChanges(repoRoot, missionDir).length > 0;
} catch {
  moved = true;
}
if (moved) green = false;

const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const record = [
  `## ${HEADINGS.gate} (${at})`,
  `Verdict: ${green ? "green" : "red"}`,
  `Commit: ${commit}`,
  problem ? `Lane: not runnable: ${problem}` : command === null ? "Lane: none, no coverage lane in AGENTS.md § Test lanes" : `Lane: coverage \`${command}\``,
  `Exit: ${exit}`,
  `Parked: ${parked}`,
  ...(parkedNote ? [`Note: scan-parked: ${parkedNote}`] : []),
  ...(moved ? ["Note: the code changed during the run"] : []),
].join("\n");

const fields = readMission();
fields.notes = appendRecord(fields.notes, record);
writeFileSync(join(missionDir, "mission.yaml"), dumpEntity("mission", fields), "utf8");
console.log(record);
process.exit(green ? 0 : 1);
