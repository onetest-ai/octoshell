/**
 * The pack's `completion-guard.mjs`: the record parser (`latestRecord`), the commit currency rule
 * (`isCurrent`, with the board path excluded), the six mission-done checks (`doneProblems`) and the
 * at-rest warning. Boards are built with the board writers inside temp git repositories. Every guard
 * call runs the module in a child `node`, as the CLI tests do, so `pnpm coverage:pack` (c8 over child
 * processes) counts it.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createCampaign, createMission, createTask, setStatus, setCriterion, updateBrief } from "../src/index.js";

const SCRIPTS = resolve(
  __dirname,
  "../../../apps/vscode-extension/resources/octobots-pack/skill/mission-planner/scripts",
);

interface GuardRecord { at: string; fields: Record<string, string>; lines: string[] }
interface Problem { check: string; message: string; next?: string }
interface Guard {
  HEADINGS: { gate: string; completion: string; override: string };
  latestRecord: (notes: string, heading: string) => GuardRecord | null;
  hasOverride: (notes: string) => boolean;
  appendRecord: (notes: string | undefined, record: string) => string;
  repoRootOf: (dir: string) => string | null;
  boardRelPath: (repoRoot: string, missionDir: string) => string;
  trackedChanges: (repoRoot: string, missionDir: string) => string[];
  isCurrent: (repoRoot: string, commit: string, missionDir: string) => boolean;
  currencyIssue: (repoRoot: string, commit: string, missionDir: string) => string | null;
  headCommit: (repoRoot: string) => string;
  scriptsDir: (repoRoot: string | null) => string;
  doneProblems: (a: { missionDir: string; fields: Record<string, unknown> }) => Problem[];
  atRestWarning: (fields: Record<string, unknown>) => string | null;
}
const GUARD = pathToFileURL(join(SCRIPTS, "completion-guard.mjs")).href;
/** Call export `name` of completion-guard.mjs in a child node; a throw there is rethrown here. */
function call(name: string, args: unknown[]): unknown {
  const src =
    `import * as g from ${JSON.stringify(GUARD)};` +
    "const [n, a] = JSON.parse(process.argv[1]);" +
    "let r; try { r = { ok: true, v: typeof g[n] === 'function' ? g[n](...a) : g[n] }; } catch (e) { r = { ok: false, e: String(e?.message ?? e) }; }" +
    "process.stdout.write(JSON.stringify(r));";
  const out = JSON.parse(execFileSync("node", ["--input-type=module", "-e", src, JSON.stringify([name, args])], { encoding: "utf8" })) as {
    ok: boolean; v?: unknown; e?: string;
  };
  if (!out.ok) throw new Error(out.e);
  return out.v;
}
const guard = new Proxy({} as Guard, {
  get: (_t, name: string) => (name === "HEADINGS" ? call(name, []) : (...a: unknown[]) => call(name, a)),
});
const entityIo = (await import(pathToFileURL(join(SCRIPTS, "entity-io.mjs")).href)) as {
  readEntity: (file: string, format: string) => Record<string, unknown>;
};

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

let tmp: string;
beforeEach(() => { tmp = realpathSync(mkdtempSync(join(tmpdir(), "guard-"))); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

/** A git repository at `<tmp>/repo` with one committed file `src.txt`. */
function initRepo(): string {
  const repo = join(tmp, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "T");
  writeFileSync(join(repo, "src.txt"), "one\n");
  commitAll(repo);
  return repo;
}
function commitAll(repo: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "c", "--allow-empty");
  return git(repo, "rev-parse", "HEAD").trim();
}

interface Board { boardRoot: string; campaignDir: string; missionDir: string; missionId: string; taskId: string }
/** A campaign with mission "M1 - Guard" (one criterion) and one task, under `<base>/.octobots`. */
function makeBoard(base: string): Board {
  const boardRoot = join(base, ".octobots");
  mkdirSync(boardRoot, { recursive: true });
  const c = createCampaign(boardRoot, { name: "Q4" });
  const m = createMission(boardRoot, c.id, { title: "M1 - Guard", acceptanceCriteria: "- [ ] it works" });
  const t = createTask(boardRoot, m.id, { name: "T1.1 - Build", acceptanceCriteria: "- [ ] built" });
  return {
    boardRoot,
    campaignDir: join(boardRoot, c.folderPath),
    missionDir: join(boardRoot, m.folderPath),
    missionId: m.id,
    taskId: `folder:${t.folderPath}`,
  };
}
function writeTc(b: Board, status: string): void {
  const dir = join(b.campaignDir, "tests", "m1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "TC-001_works.md"), `---\nid: TC-001\nstatus: ${status}\n---\n## Steps\n`);
}
const fieldsOf = (b: Board): Record<string, unknown> => entityIo.readEntity(join(b.missionDir, "mission.yaml"), "yaml");
const setNotes = (b: Board, notes: string): void => { updateBrief(b.boardRoot, "mission", b.missionId, { notes }); };
const gateRecord = (at: string, commit: string, verdict = "green"): string =>
  [`## Gate checks (${at})`, `Verdict: ${verdict}`, `Commit: ${commit}`, "Lane: coverage `pnpm coverage`", "Exit: 0", "Parked: 0 unsigned"].join("\n");
const completionRecord = (at: string, commit: string, opts: { verdict?: string; qa?: string; review?: string } = {}): string =>
  [
    `## Completion gate (${at})`,
    `Verdict: ${opts.verdict ?? "green"}`,
    `Commit: ${commit}`,
    `QA: ${opts.qa ?? "1/1 criteria passed"}`,
    `Review: ${opts.review ?? "stillOpen=0"}`,
    "Note: first",
    "Note: second",
  ].join("\n");
const checks = (ps: Problem[]): string[] => ps.map((p) => p.check);
/** Finish the board: task done, criterion ticked, TC passed. */
function finish(b: Board): void {
  setStatus(b.boardRoot, "task", b.taskId, "done");
  setCriterion(b.boardRoot, "mission", b.missionId, 1, true);
  writeTc(b, "pass");
}

describe("HEADINGS", () => {
  it("names the three record headings", () => {
    expect(guard.HEADINGS).toEqual({ gate: "Gate checks", completion: "Completion gate", override: "Completion gate overridden" });
  });
});

describe("latestRecord", () => {
  it("the last record in the notes wins, whatever its timestamp (C6)", () => {
    const notes = [gateRecord("2099-01-01T00:00:00Z", "a".repeat(40), "green"), "", gateRecord("2026-11-27T10:00:00Z", "b".repeat(40), "red")].join("\n");
    const r = guard.latestRecord(notes, "Gate checks");
    expect(r?.fields.verdict).toBe("red");
    expect(r?.at).toBe("2026-11-27T10:00:00Z");
  });

  it("a record inside a fenced block is no record (C5)", () => {
    for (const fence of ["```", "~~~", "````"]) {
      const notes = ["Example:", fence, gateRecord("2026-11-27T10:00:00Z", "a".repeat(40), "green"), fence].join("\n");
      expect(guard.latestRecord(notes, "Gate checks")).toBeNull();
    }
  });

  it("a fenced ## line does not end the record around it, and a real record after a fence counts (C5)", () => {
    const notes = [gateRecord("2026-11-27T10:00:00Z", "a".repeat(40), "red"), "```", "## not a heading", "Verdict: green", "```", "Note: after"].join("\n");
    const r = guard.latestRecord(notes, "Gate checks");
    expect(r?.fields.verdict).toBe("red");
    expect(r?.lines).toContain("Note: after");
  });

  // [name, text before the record, whether the record after it counts]
  const FENCE_TEXTS: [string, string, boolean][] = [
    ["a list-item fence", "- re-ran QA:\n- ```\n  2 failed\n  ```", true],
    ["a list-item fence with CRLF", "- ```\r\n  2 failed\r\n  ```\r", true],
    ["a nested ordered list-item fence", "- 1. ```\n     x\n     ```", true],
    ["an inline three-backtick code span", "```pnpm test``` fails", true],
    ["~~~ around ```", "~~~\n```\n~~~", true],
    ["a longer closer with trailing blanks", "```\nx\n````` \t", true],
    ["an unclosed fence", "```\n2 failed", false],
    ["a closer with text after it", "```\nx\n```js", false],
    ["a shorter fence line inside a longer fence", "````\n```\nx\n```", false],
    ["a plain fence with a closer indented four spaces", "```\nx\n    ```", false],
  ];
  it.each(FENCE_TEXTS)("fences: after %s, a record pasted as is counts: %j -> %s", (_n, text, counts) => {
    const notes = `${text}\n${gateRecord("2026-11-27T10:00:00Z", "a".repeat(40))}`;
    expect(guard.latestRecord(notes, "Gate checks") !== null).toBe(counts);
  });
  it.each(FENCE_TEXTS)("appendRecord: after %s, the appended record always counts", (_n, text) => {
    const old = gateRecord("2026-11-27T10:00:00Z", "a".repeat(40));
    const red = gateRecord("2026-11-27T11:00:00Z", "b".repeat(40), "red");
    for (const tail of ["", "\n"]) {
      const notes = guard.appendRecord(`${old}\n\n${text}${tail}`, red);
      expect(guard.latestRecord(notes, "Gate checks")?.fields.verdict).toBe("red");
      expect(notes.endsWith(`\n\n${red}`)).toBe(true);
    }
  });

  it("appendRecord closes an open fence with its own characters and adds nothing else", () => {
    expect(guard.appendRecord(undefined, "R")).toBe("R");
    expect(guard.appendRecord("", "R")).toBe("R");
    expect(guard.appendRecord("a", "R")).toBe("a\n\nR");
    expect(guard.appendRecord("a\n", "R")).toBe("a\n\nR");
    expect(guard.appendRecord("```\na\n```", "R")).toBe("```\na\n```\n\nR");
    expect(guard.appendRecord("~~~~ text\n```\na", "R")).toBe("~~~~ text\n```\na\n~~~~\n\nR");
    expect(guard.appendRecord("- ```\n  a\n", "R")).toBe("- ```\n  a\n```\n\nR");
  });

  it("never matches an override record or a legacy `: GREEN` heading as a Completion gate", () => {
    const notes = [
      "## Completion gate overridden (2026-11-27T11:00:00Z)",
      "shipping anyway",
      "Failed: tests",
      "## Completion gate (2026-10-05): GREEN",
      "Verdict: green",
    ].join("\n");
    expect(guard.latestRecord(notes, "Completion gate")).toBeNull();
    expect(guard.latestRecord(notes, "Completion gate overridden")?.lines).toContain("Failed: tests");
  });

  it("parses lowercased field keys, keeps repeated Note lines, and stops at the next heading", () => {
    const notes = `${completionRecord("2026-11-27T10:30:00Z", "c".repeat(40))}\n## Other\nVerdict: red\n`;
    const r = guard.latestRecord(notes, "Completion gate");
    expect(r?.fields.verdict).toBe("green");
    expect(r?.fields.qa).toBe("1/1 criteria passed");
    expect(r?.fields.review).toBe("stillOpen=0");
    expect(r?.lines.filter((l) => l.startsWith("Note:"))).toEqual(["Note: first", "Note: second"]);
    expect(r?.lines).not.toContain("Verdict: red");
  });

  it("returns null for empty or missing notes", () => {
    expect(guard.latestRecord("", "Gate checks")).toBeNull();
    expect(guard.latestRecord(undefined as unknown as string, "Gate checks")).toBeNull();
  });
});

describe("hasOverride", () => {
  it("is true only for a timestamped override heading", () => {
    expect(guard.hasOverride("## Completion gate overridden (2026-11-27T11:00:00Z)\nwhy")).toBe(true);
    expect(guard.hasOverride("## Completion gate (2026-11-27T11:00:00Z)\nVerdict: green")).toBe(false);
    expect(guard.hasOverride("")).toBe(false);
  });
});

describe("git helpers", () => {
  it("repoRootOf gives the toplevel, or null outside a repository", () => {
    const repo = initRepo();
    mkdirSync(join(repo, "a", "b"), { recursive: true });
    expect(guard.repoRootOf(join(repo, "a", "b"))).toBe(repo);
    expect(guard.repoRootOf(join(tmp))).toBeNull();
    expect(guard.repoRootOf(join(tmp, "missing"))).toBeNull();
  });

  it("isCurrent: true after the commit, false after a tracked change outside the board, true after board-only changes", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    const head = commitAll(repo);
    expect(guard.headCommit(repo)).toBe(head);
    expect(guard.isCurrent(repo, head, b.missionDir)).toBe(true);

    setNotes(b, "edited board");
    writeFileSync(join(b.boardRoot, "new.md"), "x");
    expect(guard.isCurrent(repo, head, b.missionDir)).toBe(true);
    expect(guard.trackedChanges(repo, b.missionDir)).toEqual([]);

    writeFileSync(join(repo, "src.txt"), "two\n");
    expect(guard.isCurrent(repo, head, b.missionDir)).toBe(false);
    expect(guard.trackedChanges(repo, b.missionDir)).toEqual([" M src.txt"]);
  });

  it("a staged change undone in the working tree makes a record stale (C4)", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    const head = commitAll(repo);
    writeFileSync(join(repo, "src.txt"), "two\n");
    git(repo, "add", "src.txt");
    writeFileSync(join(repo, "src.txt"), "one\n");
    expect(guard.isCurrent(repo, head, b.missionDir)).toBe(false);
    expect(guard.currencyIssue(repo, head, b.missionDir)).toMatch(/uncommitted tracked changes/);
  });

  it("names why a commit is not current (H4)", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    const oldHead = commitAll(repo);
    writeFileSync(join(repo, "src.txt"), "two\n");
    const head = commitAll(repo);
    const md = b.missionDir;
    expect(guard.currencyIssue(repo, head, md)).toBeNull();
    expect(guard.currencyIssue(repo, "HEAD", md)).toMatch(/not a full 40-hex/);
    expect(guard.currencyIssue(repo, head.toUpperCase(), md)).toMatch(/not a full 40-hex/);
    expect(guard.currencyIssue(repo, "f".repeat(40), md)).toMatch(/^its commit ffffffffffff is not in this repository/);
    expect(guard.currencyIssue(repo, oldHead, md)).toBe("the code changed since its commit");
  });

  it("isCurrent is false for an unknown commit, a malformed commit, and a non-repository", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    commitAll(repo);
    expect(guard.isCurrent(repo, "0000000000000000000000000000000000000000", b.missionDir)).toBe(false);
    expect(guard.isCurrent(repo, "--output=x", b.missionDir)).toBe(false);
    expect(guard.isCurrent(repo, "", b.missionDir)).toBe(false);
    expect(guard.isCurrent(join(tmp, "nope"), "a".repeat(40), b.missionDir)).toBe(false);
  });

  it("trackedChanges throws on a git error", () => {
    expect(() => guard.trackedChanges(join(tmp, "nope"), join(tmp, "nope"))).toThrow();
  });

  it("a subfolder board: isCurrent stays true and trackedChanges is empty after a mission.yaml edit", () => {
    const repo = initRepo();
    const b = makeBoard(join(repo, "apps", "x"));
    const head = commitAll(repo);
    expect(guard.boardRelPath(repo, b.missionDir)).toBe("apps/x/.octobots");
    setNotes(b, "changed");
    expect(git(repo, "status", "--porcelain")).toContain("mission.yaml");
    expect(guard.isCurrent(repo, head, b.missionDir)).toBe(true);
    expect(guard.trackedChanges(repo, b.missionDir)).toEqual([]);
  });

  it("a board not named .octobots (add-campaign.js --root board): the board is derived from the mission path", () => {
    const repo = initRepo();
    const boardRoot = join(repo, "board");
    mkdirSync(boardRoot, { recursive: true });
    const c = createCampaign(boardRoot, { name: "Q4" });
    const m = createMission(boardRoot, c.id, { title: "M1 - Guard", acceptanceCriteria: "- [ ] it works" });
    const missionDir = join(boardRoot, m.folderPath);
    const head = commitAll(repo);
    expect(guard.boardRelPath(repo, missionDir)).toBe("board");
    updateBrief(boardRoot, "mission", m.id, { notes: "changed" });
    expect(git(repo, "status", "--porcelain")).toContain("mission.yaml");
    expect(guard.isCurrent(repo, head, missionDir)).toBe(true);
    expect(guard.trackedChanges(repo, missionDir)).toEqual([]);
    writeFileSync(join(repo, "src.txt"), "two\n");
    expect(guard.isCurrent(repo, head, missionDir)).toBe(false);
    expect(guard.trackedChanges(repo, missionDir)).toEqual([" M src.txt"]);
  });

  it("the board is excluded literally: a board named b* does not hide code changes in bx/", () => {
    const repo = initRepo();
    const boardRoot = join(repo, "b*");
    mkdirSync(boardRoot, { recursive: true });
    const c = createCampaign(boardRoot, { name: "Q4" });
    const m = createMission(boardRoot, c.id, { title: "M1 - Guard", acceptanceCriteria: "- [ ] it works" });
    const missionDir = join(boardRoot, m.folderPath);
    mkdirSync(join(repo, "bx"));
    writeFileSync(join(repo, "bx", "code.txt"), "one\n");
    const head = commitAll(repo);
    expect(guard.boardRelPath(repo, missionDir)).toBe("b*");
    updateBrief(boardRoot, "mission", m.id, { notes: "changed" });
    expect(guard.isCurrent(repo, head, missionDir)).toBe(true);
    writeFileSync(join(repo, "bx", "code.txt"), "two\n");
    expect(guard.isCurrent(repo, head, missionDir)).toBe(false);
    expect(guard.trackedChanges(repo, missionDir)).toEqual([" M bx/code.txt"]);
  });

  it("scriptsDir prefers the workspace's installed scripts when they hold gate-checks.mjs", () => {
    const repo = initRepo();
    expect(guard.scriptsDir(repo)).toBe(SCRIPTS);
    expect(guard.scriptsDir(null)).toBe(SCRIPTS);
    const installed = join(repo, ".claude", "skills", "mission-planner", "scripts");
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, "gate-checks.mjs"), "");
    expect(guard.scriptsDir(repo)).toBe(installed);
  });
});

describe("doneProblems", () => {
  it("reports tasks, criteria, tests, gate-checks and completion-gate for an unfinished mission with no records", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    writeTc(b, "fail");
    commitAll(repo);
    const ps = guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) });
    expect(checks(ps)).toEqual(["tasks", "criteria", "tests", "gate-checks", "completion-gate"]);
    expect(ps[0]?.message).toContain("T1.1 - Build");
    expect(ps[0]?.message).toContain("draft");
    expect(ps[1]?.message).toContain("1");
    expect(ps[2]?.message).toContain("TC-001_works.md");
    expect(ps[3]?.next).toBe(`node ${SCRIPTS}/gate-checks.mjs ${b.missionDir}`);
    expect(ps[4]?.next).toContain("mission-completion-gate");
    expect(ps[4]?.next).toContain(`${SCRIPTS}/gate-record.mjs ${b.missionDir}`);
  });

  it("returns [] when everything is finished and both records are green and current", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    const head = commitAll(repo);
    setNotes(b, [gateRecord("2026-11-27T10:00:00Z", head), completionRecord("2026-11-27T10:30:00Z", head)].join("\n\n"));
    expect(guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) })).toEqual([]);
  });

  it("a cancelled task is no problem", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    setStatus(b.boardRoot, "task", b.taskId, "cancelled");
    const head = commitAll(repo);
    setNotes(b, [gateRecord("2026-11-27T10:00:00Z", head), completionRecord("2026-11-27T10:30:00Z", head)].join("\n\n"));
    expect(guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) })).toEqual([]);
  });

  it("Verdict: pending-human asks for awaiting approval", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    const head = commitAll(repo);
    setNotes(b, [gateRecord("2026-11-27T10:00:00Z", head), completionRecord("2026-11-27T10:30:00Z", head, { verdict: "pending-human" })].join("\n\n"));
    const ps = guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) });
    expect(checks(ps)).toEqual(["completion-gate"]);
    expect(ps[0]?.message).toContain("awaiting approval");
  });

  it("a QA count that does not match the criteria, an open review finding or a red verdict is a completion-gate problem", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    const head = commitAll(repo);
    const gate = gateRecord("2026-11-27T10:00:00Z", head);
    for (const opts of [{ qa: "2/3" }, { qa: "0/1 criteria passed" }, { qa: "2/2 criteria passed" }, { qa: "none" }, { review: "stillOpen=2" }, { review: "" }, { verdict: "red" }]) {
      setNotes(b, [gate, completionRecord("2026-11-27T10:30:00Z", head, opts)].join("\n\n"));
      const ps = guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) });
      expect(checks(ps), JSON.stringify(opts)).toEqual(["completion-gate"]);
    }
  });

  it("a red or stale Gate checks record is a gate-checks problem; a stale Completion gate is a completion-gate problem", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    const head = commitAll(repo);
    setNotes(b, [gateRecord("2026-11-27T10:00:00Z", head, "red"), completionRecord("2026-11-27T10:30:00Z", head)].join("\n\n"));
    expect(checks(guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) }))).toEqual(["gate-checks"]);

    setNotes(b, [gateRecord("2026-11-27T10:00:00Z", head), completionRecord("2026-11-27T10:30:00Z", head)].join("\n\n"));
    writeFileSync(join(repo, "src.txt"), "changed\n");
    const ps = guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) });
    expect(checks(ps)).toEqual(["gate-checks", "completion-gate"]);
    expect(ps[0]?.message).toContain("not current");
    // Uncommitted tracked changes are named as such, not as a new commit.
    expect(ps[0]?.message).toContain("uncommitted tracked changes outside the board");
    expect(ps[1]?.message).toContain("uncommitted tracked changes outside the board");

    // Committed: the code changed since the record's commit.
    commitAll(repo);
    const committed = guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) });
    expect(checks(committed)).toEqual(["gate-checks", "completion-gate"]);
    expect(committed[0]?.message).toContain("the code changed since its commit");
    expect(committed[0]?.message).not.toContain("uncommitted");
  });

  it("a mission with no M<n> token or no TC folder passes the tests check; an unreadable task is unfinished", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    rmSync(join(b.campaignDir, "tests"), { recursive: true });
    const head = commitAll(repo);
    setNotes(b, [gateRecord("2026-11-27T10:00:00Z", head), completionRecord("2026-11-27T10:30:00Z", head)].join("\n\n"));
    expect(guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) })).toEqual([]);
    writeTc(b, "fail");
    expect(guard.doneProblems({ missionDir: b.missionDir, fields: { ...fieldsOf(b), name: "Guard" } })).toEqual([]);

    mkdirSync(join(b.missionDir, "tasks", "broken"));
    writeFileSync(join(b.missionDir, "tasks", "broken", "task.yaml"), "name: [unclosed\n");
    mkdirSync(join(b.missionDir, "tasks", "legacy"));
    writeFileSync(join(b.missionDir, "tasks", "legacy", "task.md"), "# Legacy\n");
    const ps = guard.doneProblems({ missionDir: b.missionDir, fields: { ...fieldsOf(b), name: "Guard" } });
    expect(checks(ps)).toEqual(["tasks"]);
    expect(ps[0]?.message).toContain("broken");
    expect(ps[0]?.message).not.toContain("Legacy");
  });

  it("outside git, reports the problems found plus git, and skips the record checks", () => {
    const b = makeBoard(join(tmp, "plain"));
    writeTc(b, "fail");
    const ps = guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) });
    expect(checks(ps)).toEqual(["tasks", "criteria", "tests", "git"]);
    expect(ps[3]?.message).toContain("--force=<reason>");

    finish(b);
    expect(checks(guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) }))).toEqual(["git"]);
  });
});

describe("doneProblems: smoke-test checks", () => {
  it("git missing is not 'not a git repository' (H3)", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    commitAll(repo);
    const empty = join(tmp, "empty-path");
    mkdirSync(empty);
    const src =
      `import * as g from ${JSON.stringify(GUARD)};` +
      "const [md, f] = JSON.parse(process.argv[1]);" +
      "process.stdout.write(JSON.stringify(g.doneProblems({ missionDir: md, fields: f })));";
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", src, JSON.stringify([b.missionDir, fieldsOf(b)])], {
      encoding: "utf8",
      env: { ...process.env, PATH: empty },
    });
    const problems = JSON.parse(out) as Problem[];
    expect(problems.find((p) => p.check === "git")?.message).toMatch(/^git was not found on PATH/);
    expect(checks(problems)).not.toContain("gate-checks");
  });

  it("a mission with no acceptance criteria cannot be done (C7)", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    const head = commitAll(repo);
    setNotes(b, [gateRecord("2026-11-27T10:00:00Z", head), completionRecord("2026-11-27T10:30:00Z", head, { qa: "0/0" })].join("\n\n"));
    const ps = guard.doneProblems({ missionDir: b.missionDir, fields: { ...fieldsOf(b), acceptanceCriteria: [] } });
    const p = ps.find((x) => x.check === "criteria");
    expect(p?.message).toBe("the mission has no acceptance criteria");
    expect(p?.next).toMatch(/set-criterion\.js .* add "<criterion>"/);
  });

  it("a criterion with no text cannot be done, ticked or not (N6)", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    const fields = { ...fieldsOf(b), acceptanceCriteria: [{ text: " \t", done: true }, { text: "real", done: true }] };
    const p = guard.doneProblems({ missionDir: b.missionDir, fields }).find((x) => x.check === "criteria");
    expect(p?.message).toBe("1 of 2 acceptance criteria have no text");
    expect(p?.next).toContain("write or remove");
  });

  it("a symlinked mission.yaml is refused: the checks would read another folder than the mission's (N1)", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    const fake = join(b.campaignDir, "missions", "fake");
    mkdirSync(fake);
    symlinkSync(join(b.missionDir, "mission.yaml"), join(fake, "mission.yaml"));
    const p = guard.doneProblems({ missionDir: fake, fields: fieldsOf(b) }).find((x) => x.check === "file");
    expect(p?.message).toContain("is a symlink");
    expect(p?.next).toContain(b.missionDir);
    expect(guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) }).some((x) => x.check === "file")).toBe(false);
  });

  it("pending-human tells the agent to wait for the person, not to rerun phases 2-3 (M5)", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    const head = commitAll(repo);
    setNotes(b, [gateRecord("2026-11-27T10:00:00Z", head), completionRecord("2026-11-27T10:30:00Z", head, { verdict: "pending-human" })].join("\n\n"));
    const p = guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) }).find((x) => x.check === "completion-gate")!;
    expect(p.message).toMatch(/a human must check/);
    expect(p.next).toMatch(/set-status\.js .* 'M1 - .*' awaiting approval/);
    expect(p.next).toMatch(/gate-record\.mjs .* --verdict green --qa 1\/1 --still-open 0 --note "human check: <who>, <what was checked>"/);
    expect(p.next).not.toMatch(/phases 2-3/);
  });

  it("the pending-human command is safe to paste for any title", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    const head = commitAll(repo);
    setNotes(b, [gateRecord("2026-11-27T10:00:00Z", head), completionRecord("2026-11-27T10:30:00Z", head, { verdict: "pending-human" })].join("\n\n"));
    const f = { ...fieldsOf(b), name: 'M1 "x" $HOME `id` it\'s! done' };
    const p = guard.doneProblems({ missionDir: b.missionDir, fields: f }).find((x) => x.check === "completion-gate")!;
    expect(p.next).toContain(`'M1 "x" $HOME \`id\` it'\\''s! done' awaiting approval`);
  });

  it("a symlinked mission folder still finds the campaign's tests (C1)", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    writeTc(b, "fail");
    commitAll(repo);
    const link = join(tmp, "link");
    symlinkSync(b.missionDir, link);
    expect(checks(guard.doneProblems({ missionDir: link, fields: fieldsOf(b) }))).toContain("tests");
  });

  /** A finished board with both records green, whose mission folder is a symlink to a folder outside the campaign. */
  function linkedMission(): { b: Board; fields: Record<string, unknown> } {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    const store = join(repo, ".octobots", "store");
    renameSync(b.missionDir, store);
    symlinkSync(store, b.missionDir);
    const head = commitAll(repo);
    // The board writers do not follow a symlinked mission folder, so the notes are passed in, not written.
    const notes = [gateRecord("2026-11-27T10:00:00Z", head), completionRecord("2026-11-27T10:30:00Z", head)].join("\n\n");
    return { b, fields: { ...fieldsOf(b), notes } };
  }
  it("missions/m1 itself a symlink: the campaign folder of the path given is checked (M-3)", () => {
    const { b, fields } = linkedMission();
    expect(guard.doneProblems({ missionDir: b.missionDir, fields })).toEqual([]);
    writeTc(b, "fail");
    const ps = guard.doneProblems({ missionDir: b.missionDir, fields });
    expect(checks(ps)).toEqual(["tests"]);
    expect(ps[0]?.message).toBe("1 test case(s) not passed: TC-001_works.md (fail)");
  });

  it("a campaign reached through a symlink is checked once (M-3)", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    writeTc(b, "fail");
    commitAll(repo);
    const link = join(tmp, "camp");
    symlinkSync(b.campaignDir, link);
    const p = guard.doneProblems({ missionDir: join(link, relative(b.campaignDir, b.missionDir)), fields: fieldsOf(b) }).find((x) => x.check === "tests");
    expect(p?.message).toBe("1 test case(s) not passed: TC-001_works.md (fail)");
  });

  it("a tests/m<n> that exists but cannot be read is a tests problem, not 'no tests' (M-2)", () => {
    const repo = initRepo();
    const b = makeBoard(repo);
    finish(b);
    const dir = join(b.campaignDir, "tests", "m1");
    rmSync(dir, { recursive: true });
    writeFileSync(dir, "not a folder\n"); // ENOTDIR: holds for any user, root included
    const head = commitAll(repo);
    setNotes(b, [gateRecord("2026-11-27T10:00:00Z", head), completionRecord("2026-11-27T10:30:00Z", head)].join("\n\n"));
    const ps = guard.doneProblems({ missionDir: b.missionDir, fields: fieldsOf(b) });
    expect(checks(ps)).toEqual(["tests"]);
    expect(ps[0]?.message).toContain(`cannot read ${dir}: ENOTDIR`);
    expect(ps[0]?.message).not.toContain("\n");
  });
});

describe("atRestWarning", () => {
  const done = (notes?: string): Record<string, unknown> => ({ name: "M1 - Guard", status: "done", notes });

  it("warns about a done mission with no completion record", () => {
    expect(guard.atRestWarning(done())).toContain("M1 - Guard");
    expect(guard.atRestWarning(done(completionRecord("2026-11-27T10:30:00Z", "a".repeat(40), { verdict: "red" })))).toEqual(expect.any(String));
  });

  it("is null with an override, or a green record of any age", () => {
    expect(guard.atRestWarning(done("## Completion gate overridden (2026-11-27T11:00:00Z)\nwhy"))).toBeNull();
    expect(guard.atRestWarning(done(completionRecord("2020-01-01T00:00:00Z", "0".repeat(40))))).toBeNull();
  });

  const LEGACY: [string, boolean][] = [
    ["## Completion gate (2026-10-08): GREEN", false],
    ["## Completion gate (2026-10-08) - GREEN", false],
    ["## Completion gate (2026-10-09), green", false],
    ["## Mission completion gate (2026-10-27) — GREEN", false],
    ["## Mission-completion gate (2026-10-09), GREEN. All checks pass", false],
    ["## Completion gate 2026-10-15: GREEN (lint, tests)", false],
    ["## Completion gate — GREEN (2026-10-20, Max)", false],
    ["## Completion gate, 2026-10-22: GREEN", false],
    ["## Mission completion gate (2026-10-23): GREEN except a flaky e2e", false],
    ["## Completion gate (2026-11-27): GREEN? NO, RED", true],
    ["## Completion gate (2026-11-27): not green", true],
    ["## Completion gate overridden by hand: GREEN", true],
    ["### Completion gate (2026-10-08): GREEN", true],
    ["```\n## Completion gate (2026-10-08): GREEN\n```", true],
    ["## Completion gate (2026-10-08): GREEN\n\n## Completion gate (2026-10-09): RED", true],
    ["## Completion gate (2026-10-08): RED\n\n## Completion gate (2026-10-09): GREEN", false],
    ["## Completion gate (2026-10-08): GREEN\n\n## Completion gate notes\nfollow-ups", false],
  ];
  it.each(LEGACY)("legacy heading %j warns: %s", (notes, warns) => {
    expect(guard.atRestWarning(done(notes)) !== null).toBe(warns);
  });

  it("the last completion event decides (document order)", () => {
    const green = completionRecord("2026-11-27T10:00:00Z", "a".repeat(40));
    const red = completionRecord("2026-11-27T12:00:00Z", "a".repeat(40), { verdict: "red" });
    expect(guard.atRestWarning(done([green, red].join("\n\n")))).toEqual(expect.any(String));
    expect(guard.atRestWarning(done([red, "## Completion gate overridden (2026-11-27T11:00:00Z)\nwhy"].join("\n\n")))).toBeNull();
    expect(guard.atRestWarning(done(["## Completion gate (2026-10-08): GREEN", red].join("\n\n")))).toEqual(expect.any(String));
  });

  it.each([
    ["RED (not yet green)", true],
    ["not fully green", true],
    ["RED, NOT GREEN", true],
    ["was RED, now GREEN", false],
    ["not yet fully green", true],
    ["GREEN (2 nits not fixed)", false],
    ["GREEN, was not yet green on the first run", false],
    ["GREEN (2 nits, not blocking green)", false],
  ])("legacy heading: Completion gate — %s warns: %s (N8)", (tail, warns) => {
    expect(guard.atRestWarning({ name: "M1", status: "done", notes: `## Completion gate — ${tail}` }) !== null).toBe(warns);
  });

  it("reads Verdict like the guard does: a lowercase key counts", () => {
    const lower = completionRecord("2026-11-27T10:00:00Z", "a".repeat(40)).replace("Verdict:", "verdict:");
    expect(guard.atRestWarning(done(lower))).toBeNull();
    const red = lower.replace("verdict: green", "verdict: red");
    expect(guard.atRestWarning(done(red))).toEqual(expect.any(String));
  });

  it("is null for a mission that is not done", () => {
    expect(guard.atRestWarning({ name: "M1", status: "executing" })).toBeNull();
    expect(guard.atRestWarning({ name: "M1" })).toBeNull();
  });
});

