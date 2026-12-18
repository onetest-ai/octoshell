// set-status.js runs the workspace's start checks (.octobots/start-checks.json) on a real move into
// executing. Each test builds a temp board, declares checks that call a stub script, and runs
// set-status.js as a subprocess (so `pnpm coverage:pack` counts it). The stub records its argv and cwd,
// prints a line, and exits with the code it is given.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBug, createCampaign, createMission, createTask } from "../src/write.js";
import { dumpEntity, loadEntity, type EntityKind } from "../src/entity-schema.js";

const SET_STATUS = resolve(__dirname, "../../../apps/vscode-extension/resources/octobots-pack/skill/mission-planner/scripts/set-status.js");

const STUB = `import { appendFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const [exit, line, ...rest] = process.argv.slice(2);
appendFileSync(join(dirname(fileURLToPath(import.meta.url)), "calls.jsonl"), JSON.stringify({ args: rest, cwd: process.cwd() }) + "\\n");
if (exit === "edit") { appendFileSync(rest[0], "# edited by the check\\n"); process.exit(0); }
if (exit === "delete") { rmSync(rest[0]); process.exit(0); }
console.log(line);
process.exit(Number(exit));
`;

const REVIEW = "## Plan review (ba, tech-lead, 2026-12-18)\nReviewers: ba (Ann), tech-lead (Tom)\nVerdict: approved";

let project: string;
let board: string;

function makeProject(): string {
  const p = realpathSync(mkdtempSync(join(tmpdir(), "start-checks-set-status-")));
  mkdirSync(join(p, ".octobots"));
  writeFileSync(join(p, "stub.mjs"), STUB, "utf8");
  return p;
}

beforeEach(() => {
  project = makeProject();
  board = join(project, ".octobots");
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

/** Declare checks in `p`: each is [name, kinds, exit, line, ...extra args (placeholders allowed)]. */
function config(p: string, checks: Array<{ name?: string; kinds?: string[]; exit: string | number; line?: string; args?: string[]; warn?: number[] }>): void {
  const value = {
    version: 1,
    checks: checks.map((c, i) => ({
      name: c.name ?? (i === 0 ? "delivery plan" : `check ${i}`),
      kinds: c.kinds ?? ["task", "bug", "mission"],
      command: ["node", "stub.mjs", String(c.exit), c.line ?? "PLAN-CHECK no-plan alpha", ...(c.args ?? ["{campaign}", "{ref}"])],
      warnExitCodes: c.warn ?? [],
    })),
  };
  writeFileSync(join(p, ".octobots", "start-checks.json"), JSON.stringify(value), "utf8");
}

const calls = (p = project): Array<{ args: string[]; cwd: string }> =>
  existsSync(join(p, "calls.jsonl")) ? readFileSync(join(p, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];

function setStatus(dir: string, title: string, state: string, extra: string[] = [], cwd = project) {
  const r = spawnSync("node", [SET_STATUS, dir, title, state, ...extra], { cwd, encoding: "utf8", env: { ...process.env, CLAUDE_CODE_SESSION_ID: "" } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const yamlOf = (dir: string, kind: EntityKind) => join(dir, `${kind}.yaml`);
const fieldsOf = (dir: string, kind: EntityKind) => loadEntity(readFileSync(yamlOf(dir, kind), "utf8"));
function patch(dir: string, kind: EntityKind, p: Record<string, unknown>): void {
  writeFileSync(yamlOf(dir, kind), dumpEntity(kind, { ...fieldsOf(dir, kind), ...p } as never), "utf8");
}

function taskBoard(b = board) {
  const c = createCampaign(b, { name: "Alpha" });
  const m = createMission(b, c.id, { title: "M3 - Auth" });
  const t = createTask(b, m.id, { name: "T3.1 - Login" });
  return { campaign: c.folderPath.split("/").pop()!, missionDir: join(b, m.folderPath), taskDir: join(b, t.folderPath), campaignId: c.id, missionId: m.id };
}

describe("set-status.js start checks", () => {
  it("moves a task into executing when its check passes, with the filled argv and the root as cwd", () => {
    const { campaign, taskDir } = taskBoard();
    config(project, [{ exit: 0, line: "PLAN-CHECK ok r1 T3.1" }]);
    const r = setStatus(taskDir, "T3.1 - Login", "executing");
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(fieldsOf(taskDir, "task").status).toBe("executing");
    expect(calls()).toEqual([{ args: [campaign, "T3.1"], cwd: project }]);
  });

  it("treats `in progress` as a move into executing", () => {
    const { taskDir } = taskBoard();
    config(project, [{ exit: 3 }]);
    expect(setStatus(taskDir, "T3.1 - Login", "in progress").status).toBe(3);
  });

  it("refuses a failing check with exit 3, writing nothing and showing the output and the override", () => {
    const { taskDir } = taskBoard();
    config(project, [{ exit: 3 }]);
    const before = readFileSync(yamlOf(taskDir, "task"));
    const r = setStatus(taskDir, "T3.1 - Login", "executing");
    expect(r.status).toBe(3);
    expect(readFileSync(yamlOf(taskDir, "task")).equals(before)).toBe(true);
    expect(r.stderr).toContain('refusing to move "T3.1 - Login" into executing');
    expect(r.stderr).toContain("[delivery plan] (exit 3)");
    expect(r.stderr).toContain("  PLAN-CHECK no-plan alpha");
    expect(r.stderr).toContain("--force=<reason>");
  });

  it("starts with --force and records the override in the notes", () => {
    const { taskDir } = taskBoard();
    config(project, [{ exit: 3 }]);
    const r = setStatus(taskDir, "T3.1 - Login", "executing", ["--force=plan comes tomorrow"]);
    expect(r.status).toBe(0);
    const f = fieldsOf(taskDir, "task");
    expect(f.status).toBe("executing");
    expect(f.notes).toMatch(/## Start check overridden \(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\)\nplan comes tomorrow\nFailed: delivery plan: PLAN-CHECK no-plan alpha/);
  });

  it("goes ahead on a warn code and prints the warning", () => {
    const { taskDir } = taskBoard();
    config(project, [{ exit: 4, line: "PLAN-CHECK no-item alpha T3.1", warn: [4] }]);
    const r = setStatus(taskDir, "T3.1 - Login", "executing");
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('warning: start check "delivery plan" (exit 4): PLAN-CHECK no-item alpha T3.1');
    expect(fieldsOf(taskDir, "task").status).toBe("executing");
  });

  it("checks a bug under a mission with that mission's ref", () => {
    const { missionId, campaign } = taskBoard();
    const b = createBug(board, { missionId }, { title: "B5.1 - Crash" });
    config(project, [{ exit: 0, args: ["{campaign}", "{mission}", "{ref}", "{kind}"] }]);
    expect(setStatus(join(board, b.folderPath), "B5.1 - Crash", "executing").status).toBe(0);
    expect(calls()[0]!.args).toEqual([campaign, "M3", "B5.1", "bug"]);
  });

  it("refuses a bug filed under a campaign when {mission} sits before a kept argument", () => {
    const { campaignId } = taskBoard();
    const b = createBug(board, { campaignId }, { title: "B1 - Notes wiped" });
    config(project, [{ exit: 0, args: ["{campaign}", "{mission}", "{ref}"] }]);
    const r = setStatus(join(board, b.folderPath), "B1 - Notes wiped", "executing");
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("{mission} has no value for B1");
    expect(calls()).toEqual([]);
  });

  it("runs a bug filed under a campaign with {campaign} {ref}", () => {
    const { campaignId, campaign } = taskBoard();
    const b = createBug(board, { campaignId }, { title: "B1 - Notes wiped" });
    config(project, [{ exit: 0 }]);
    expect(setStatus(join(board, b.folderPath), "B1 - Notes wiped", "executing").status).toBe(0);
    expect(calls()[0]!.args).toEqual([campaign, "B1"]);
  });

  it("refuses a mission with a review whose check fails", () => {
    const { missionDir } = taskBoard();
    patch(missionDir, "mission", { notes: REVIEW });
    config(project, [{ exit: 3 }]);
    const r = setStatus(missionDir, "M3 - Auth", "executing");
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("[delivery plan]");
    expect(r.stderr).not.toContain("no plan review");
  });

  it("refuses a mission with no review and a failing check once, naming both; --force records both", () => {
    const { missionDir } = taskBoard();
    config(project, [{ exit: 3 }]);
    const r = setStatus(missionDir, "M3 - Auth", "executing");
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("no plan review is recorded");
    expect(r.stderr).toContain("[delivery plan] (exit 3)");
    const forced = setStatus(missionDir, "M3 - Auth", "executing", ["--force=both known"]);
    expect(forced.status).toBe(0);
    const notes = fieldsOf(missionDir, "mission").notes;
    expect(notes).toMatch(/## Plan review overridden \(\d{4}-\d{2}-\d{2}\)\nboth known/);
    expect(notes).toMatch(/## Start check overridden \([^)]+\)\nboth known\nFailed: delivery plan: PLAN-CHECK no-plan alpha/);
  });

  it("still refuses a mission with no review when its checks pass, without a start-check record on --force", () => {
    const { missionDir } = taskBoard();
    config(project, [{ exit: 0 }]);
    expect(setStatus(missionDir, "M3 - Auth", "executing").status).toBe(3);
    expect(setStatus(missionDir, "M3 - Auth", "executing", ["--force=x"]).status).toBe(0);
    expect(fieldsOf(missionDir, "mission").notes).not.toContain("Start check overridden");
  });

  it("runs nothing for an entity that is already executing", () => {
    const { taskDir } = taskBoard();
    patch(taskDir, "task", { status: "executing" });
    config(project, [{ exit: 3 }]);
    expect(setStatus(taskDir, "T3.1 - Login", "executing").status).toBe(0);
    expect(calls()).toEqual([]);
  });

  it("runs nothing for a campaign", () => {
    const c = createCampaign(board, { name: "Beta" });
    config(project, [{ exit: 3 }]);
    expect(setStatus(join(board, c.folderPath), "Beta", "executing").status).toBe(0);
    expect(calls()).toEqual([]);
  });

  it("runs nothing on a move to another status", () => {
    const { taskDir } = taskBoard();
    config(project, [{ exit: 3 }]);
    expect(setStatus(taskDir, "T3.1 - Login", "done").status).toBe(0);
    expect(calls()).toEqual([]);
  });

  it("changes nothing without a config", () => {
    const { taskDir } = taskBoard();
    const r = setStatus(taskDir, "T3.1 - Login", "executing");
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
  });

  it("exits 2 on a malformed config, naming it, even with --force", () => {
    const { taskDir } = taskBoard();
    writeFileSync(join(board, "start-checks.json"), "{ nope", "utf8");
    for (const extra of [[], ["--force=x"]]) {
      const r = setStatus(taskDir, "T3.1 - Login", "executing", extra);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("start-checks.json");
    }
    expect(fieldsOf(taskDir, "task").status).not.toBe("executing");
  });

  it("writes nothing when a check changed the entity file, keeping the check's edit", () => {
    const { taskDir } = taskBoard();
    config(project, [{ exit: "edit", args: [yamlOf(taskDir, "task")] }]);
    const r = setStatus(taskDir, "T3.1 - Login", "executing");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("changed while the start checks ran; re-run");
    const text = readFileSync(yamlOf(taskDir, "task"), "utf8");
    expect(text).toContain("# edited by the check");
    expect(loadEntity(text).status).not.toBe("executing");
  });

  it("exits 2, never 1, when a check deleted the entity file", () => {
    const { taskDir } = taskBoard();
    config(project, [{ exit: "delete", args: [yamlOf(taskDir, "task")] }]);
    const r = setStatus(taskDir, "T3.1 - Login", "executing");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("changed while the start checks ran; re-run");
    expect(existsSync(yamlOf(taskDir, "task"))).toBe(false);
  });

  it("exits 2 naming the file when the mission above a task cannot be read", () => {
    const { taskDir, missionDir } = taskBoard();
    config(project, [{ exit: 0 }]);
    writeFileSync(yamlOf(missionDir, "mission"), "name: [unclosed\n");
    const r = setStatus(taskDir, "T3.1 - Login", "executing");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(yamlOf(missionDir, "mission"));
    expect(calls()).toEqual([]);
  });

  it("names the title when a task with no ref has a placeholder with no value", () => {
    const { missionId } = taskBoard();
    const t = createTask(board, missionId, { name: "Fix login" });
    config(project, [{ exit: 0, args: ["{ref}", "{campaign}"] }]);
    const r = setStatus(join(board, t.folderPath), "Fix login", "executing");
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("{ref} has no value for Fix login");
  });

  it("refuses a bug with no ref instead of checking the campaign alone", () => {
    const { campaignId } = taskBoard();
    const b = createBug(board, { campaignId }, { title: "Login crash" });
    config(project, [{ exit: 0 }]);
    const r = setStatus(join(board, b.folderPath), "Login crash", "executing");
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("{ref} has no value for Login crash");
    expect(calls()).toEqual([]);
  });

  it("checks a bug by its folder name with BUG-{folder}", () => {
    const { campaignId, campaign } = taskBoard();
    const b = createBug(board, { campaignId }, { title: "Login crash" });
    config(project, [{ exit: 0, args: ["{campaign}", "BUG-{folder}"] }]);
    expect(setStatus(join(board, b.folderPath), "Login crash", "executing").status).toBe(0);
    expect(calls()[0]!.args).toEqual([campaign, `BUG-${b.folderPath.split("/").pop()}`]);
  });

  it("uses the entity's own checkout's config and cwd, whatever the caller's folder", () => {
    const other = makeProject();
    try {
      config(project, [{ exit: 3 }]);
      const { taskDir } = taskBoard(join(other, ".octobots"));
      config(other, [{ exit: 0 }]);
      const r = setStatus(taskDir, "T3.1 - Login", "executing", [], project);
      expect(r.status).toBe(0);
      expect(calls(other).map((c) => c.cwd)).toEqual([other]);
      expect(calls(project)).toEqual([]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

// delivery-monitor's documented `plan check` exits (sdlc-skills 0.3.9): 0 ok, 2 usage or damaged plan,
// 3 no open plan, 4 plan open but the ref is not an item. Pinned against a stub so octoshell's tests
// never depend on that repo; a consumer that only warns on 4 lists it in warnExitCodes.
describe("contract: delivery-monitor plan check exits (stub)", () => {
  const cases: Array<[number, number[], "start" | "refuse" | "warn"]> = [
    [0, [], "start"],
    [2, [4], "refuse"],
    [3, [4], "refuse"],
    [4, [], "refuse"],
    [4, [4], "warn"],
  ];
  for (const [exit, warn, expected] of cases) {
    it(`exit ${exit} with warnExitCodes ${JSON.stringify(warn)} → ${expected}`, () => {
      const { taskDir } = taskBoard();
      config(project, [{ exit, warn, line: `PLAN-CHECK exit-${exit}` }]);
      const r = setStatus(taskDir, "T3.1 - Login", "executing");
      expect(r.status).toBe(expected === "refuse" ? 3 : 0);
      expect(r.stderr.includes("warning: start check")).toBe(expected === "warn");
    });
  }
});
