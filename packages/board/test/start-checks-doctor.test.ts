// doctor.js health checks for `.octobots/start-checks.json`: a malformed file fails, a script a check
// names that is missing warns, and a config the workspace's own set-status.js cannot run warns (agents
// would start work unchecked while the dropdown checks). Runs doctor.js as a subprocess, HOME isolated.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPTS = resolve(__dirname, "../../../apps/vscode-extension/resources/octobots-pack/skill/mission-planner/scripts");

type Finding = { level: string; area: string; msg: string; fix?: string };
let projectDir: string;
beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "start-checks-doctor-"));
  mkdirSync(join(projectDir, ".octobots"));
});
afterEach(() => rmSync(projectDir, { recursive: true, force: true }));

function findings(): Finding[] {
  const home = mkdtempSync(join(tmpdir(), "doctor-home-"));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.CLAUDE_CONFIG_DIR;
  let out: string;
  try {
    out = execFileSync("node", [join(SCRIPTS, "doctor.js"), "--root", projectDir, "--json"], { encoding: "utf8", env });
  } catch (err: unknown) {
    out = (err as { stdout?: string }).stdout ?? "";
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return (JSON.parse(out) as { findings: Finding[] }).findings.filter((f) => f.area === "start-checks");
}

const config = (command: string[]) =>
  writeFileSync(join(projectDir, ".octobots", "start-checks.json"), JSON.stringify({ version: 1, checks: [{ name: "delivery plan", kinds: ["task"], command }] }));
function workspaceSetStatus(text: string): void {
  const dir = join(projectDir, ".claude", "skills", "mission-planner", "scripts");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "set-status.js"), text);
}
const CURRENT = 'import { entityContext, runStartChecks } from "./start-checks.mjs";\n';

describe("doctor.js start checks", () => {
  it("says nothing without a config", () => {
    expect(findings()).toEqual([]);
  });

  it("fails a malformed config, naming it", () => {
    writeFileSync(join(projectDir, ".octobots", "start-checks.json"), "{ nope");
    const f = findings();
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ level: "fail", fix: "fix the file or remove it" });
    expect(f[0]!.msg).toContain("start-checks.json");
  });

  it("warns about a script path a check names that does not exist, and only about script paths", () => {
    workspaceSetStatus(CURRENT);
    config(["node", ".claude/skills/delivery-monitor/scripts/delivery.mjs", "plan", "check", "{campaign}", "x.mjs", "a/b"]);
    const f = findings();
    expect(f.filter((x) => x.level === "warn").map((x) => x.msg)).toEqual([
      'check "delivery plan" names .claude/skills/delivery-monitor/scripts/delivery.mjs, which does not exist in the workspace',
    ]);
  });

  it("is ok when every named script exists", () => {
    workspaceSetStatus(CURRENT);
    mkdirSync(join(projectDir, "tools"), { recursive: true });
    writeFileSync(join(projectDir, "tools", "plan.sh"), "");
    config(["tools/plan.sh", "{ref}"]);
    expect(findings()).toEqual([{ level: "ok", area: "start-checks", msg: "1 start check(s) declared in .octobots/start-checks.json" }]);
  });

  it("warns when the workspace's set-status.js does not run start checks", () => {
    workspaceSetStatus('import { doneProblems } from "./completion-guard.mjs";\n');
    config(["node", "-e", ""]);
    const f = findings();
    expect(f).toContainEqual({
      level: "warn",
      area: "start-checks",
      msg: "this workspace's set-status.js does not run start checks: agents start work unchecked, only the status dropdown checks",
      fix: "reconcile set-status.js (octobots-doctor skill), then reinstall the pack",
    });
  });

  it("warns, never reports ok, when the workspace has no readable set-status.js", () => {
    config(["node", "-e", ""]);
    const f = findings();
    expect(f.some((x) => x.level === "ok")).toBe(false);
    expect(f).toContainEqual({
      level: "warn",
      area: "start-checks",
      msg: "this workspace's set-status.js is missing or unreadable: agents start work unchecked, only the status dropdown checks",
      fix: 'run "Octobots: Install Octobots Pack"',
    });
  });
});
