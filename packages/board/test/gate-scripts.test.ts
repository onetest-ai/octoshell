/**
 * The pack's gate scripts (`gate-record.mjs`, ...). Each runs as a child `node` process so
 * `pnpm coverage:pack` (c8 over child processes) counts it. Boards are built with the board writers
 * inside temp git repositories.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, realpathSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createCampaign, createMission, setCriterion } from "../src/index.js";

const SCRIPTS = resolve(
  __dirname,
  "../../../apps/vscode-extension/resources/octobots-pack/skill/mission-planner/scripts",
);
const entityIo = (await import(pathToFileURL(join(SCRIPTS, "entity-io.mjs")).href)) as {
  readEntity: (file: string, format: string) => { notes?: string };
  dumpEntity: (kind: string, fields: { notes?: string }) => string;
};
const guard = (await import(pathToFileURL(join(SCRIPTS, "completion-guard.mjs")).href)) as {
  latestRecord: (notes: string, heading: string) => { fields: Record<string, string>; lines: string[] } | null;
};

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
function run(script: string, args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync("node", [join(SCRIPTS, script), ...args], { encoding: "utf8" });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

let tmp: string;
beforeEach(() => { tmp = realpathSync(mkdtempSync(join(tmpdir(), "gate-"))); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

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
/** A mission with `n` criteria under `<base>/.octobots`; returns its folder. */
function makeMission(base: string, n: number): string {
  const boardRoot = join(base, ".octobots");
  mkdirSync(boardRoot, { recursive: true });
  const c = createCampaign(boardRoot, { name: "Q4" });
  const criteria = Array.from({ length: n }, (_, i) => `- [ ] criterion ${i + 1}`).join("\n");
  const m = createMission(boardRoot, c.id, { title: "M1 - Guard", acceptanceCriteria: criteria });
  return join(boardRoot, m.folderPath);
}
const notesOf = (missionDir: string): string => entityIo.readEntity(join(missionDir, "mission.yaml"), "yaml").notes ?? "";

describe("gate-record.mjs", () => {
  it("writes a green record for 3/3 and stillOpen 0, readable by latestRecord", () => {
    const repo = initRepo();
    const dir = makeMission(repo, 3);
    const head = commitAll(repo);
    const r = run("gate-record.mjs", [dir, "--verdict", "green", "--qa", "3/3", "--still-open", "0"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("## Completion gate (");
    const notes = notesOf(dir);
    expect(notes).toMatch(/## Completion gate \(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\)\nVerdict: green\nCommit: [0-9a-f]{40}\nQA: 3\/3 criteria passed\nReview: stillOpen=0$/);
    const rec = guard.latestRecord(notes, "Completion gate");
    expect(rec?.fields.verdict).toBe("green");
    expect(rec?.fields.commit).toBe(head);
  });

  it("appends after existing notes with a blank line", () => {
    const repo = initRepo();
    const dir = makeMission(repo, 1);
    expect(run("gate-record.mjs", [dir, "--verdict", "red", "--qa", "0/1", "--still-open", "1"]).code).toBe(0);
    expect(run("gate-record.mjs", [dir, "--verdict", "green", "--qa", "1/1", "--still-open", "0"]).code).toBe(0);
    expect(notesOf(dir)).toMatch(/stillOpen=1\n\n## Completion gate \(/);
  });

  it("refuses green when the QA count is off, naming the number", () => {
    const repo = initRepo();
    const three = makeMission(repo, 3);
    const a = run("gate-record.mjs", [three, "--verdict", "green", "--qa", "2/3", "--still-open", "0"]);
    expect(a.code).toBe(3);
    expect(a.err).toContain("2/3");
    expect(notesOf(three)).not.toContain("Completion gate");
  });

  it("refuses green when the mission has 4 criteria and --qa says 3/3", () => {
    const repo = initRepo();
    const four = makeMission(repo, 4);
    const r = run("gate-record.mjs", [four, "--verdict", "green", "--qa", "3/3", "--still-open", "0"]);
    expect(r.code).toBe(3);
    expect(r.err).toContain("4");
  });

  it("refuses green with stillOpen above 0", () => {
    const repo = initRepo();
    const dir = makeMission(repo, 3);
    const r = run("gate-record.mjs", [dir, "--verdict", "green", "--qa", "3/3", "--still-open", "1"]);
    expect(r.code).toBe(3);
    expect(r.err).toContain("stillOpen");
  });

  it("records red and pending-human, with every --note", () => {
    const repo = initRepo();
    const dir = makeMission(repo, 3);
    expect(run("gate-record.mjs", [dir, "--verdict", "red", "--qa", "1/3", "--still-open", "2"]).code).toBe(0);
    const p = run("gate-record.mjs", [dir, "--verdict", "pending-human", "--qa", "3/3", "--still-open", "0", "--note", "first", "--note", "second"]);
    expect(p.code).toBe(0);
    const rec = guard.latestRecord(notesOf(dir), "Completion gate");
    expect(rec?.fields.verdict).toBe("pending-human");
    expect(rec?.lines.filter((l) => l.startsWith("Note:"))).toEqual(["Note: first", "Note: second"]);
  });

  it("exits 2 on a bad verdict, a missing --qa, a bad --qa, a bad --still-open or no path", () => {
    const repo = initRepo();
    const dir = makeMission(repo, 1);
    expect(run("gate-record.mjs", [dir, "--verdict", "blue", "--qa", "1/1", "--still-open", "0"]).code).toBe(2);
    expect(run("gate-record.mjs", [dir, "--verdict", "green", "--still-open", "0"]).code).toBe(2);
    expect(run("gate-record.mjs", [dir, "--verdict", "green", "--qa", "x", "--still-open", "0"]).code).toBe(2);
    expect(run("gate-record.mjs", [dir, "--verdict", "green", "--qa", "1/1", "--still-open", "-1"]).code).toBe(2);
    expect(run("gate-record.mjs", ["--verdict", "green", "--qa", "1/1", "--still-open", "0"]).code).toBe(2);
    expect(notesOf(dir)).not.toContain("Completion gate");
  });

  it("refuses on a dirty tracked file outside the board", () => {
    const repo = initRepo();
    const dir = makeMission(repo, 1);
    commitAll(repo);
    writeFileSync(join(repo, "src.txt"), "two\n");
    const r = run("gate-record.mjs", [dir, "--verdict", "green", "--qa", "1/1", "--still-open", "0"]);
    expect(r.code).toBe(3);
    expect(r.err).toContain("commit or stash");
  });

  it("refuses outside a git repository", () => {
    const dir = makeMission(join(tmp, "plain"), 1);
    const r = run("gate-record.mjs", [dir, "--verdict", "green", "--qa", "1/1", "--still-open", "0"]);
    expect(r.code).toBe(3);
  });
  it("refuses green for a mission with no criteria (C7)", () => {
    const repo = initRepo();
    const dir = makeMission(repo, 0);
    commitAll(repo);
    const r = run("gate-record.mjs", [dir, "--verdict", "green", "--qa", "0/0", "--still-open", "0"]);
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/the mission has no acceptance criteria/);
    expect(notesOf(dir)).not.toContain("Completion gate");
  });

  it("refuses green for a criterion with no text (N6)", () => {
    const repo = initRepo();
    const dir = makeMission(repo, 1);
    writeFileSync(join(dir, "mission.yaml"), 'name: M1 - Guard\nstatus: executing\nacceptance_criteria:\n  - text: "  "\n    done: true\n');
    commitAll(repo);
    const r = run("gate-record.mjs", [dir, "--verdict", "green", "--qa", "1/1", "--still-open", "0"]);
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/1 acceptance criterion\(s\) with no text/);
    expect(notesOf(dir)).toBe("");
  });

  it("an unreadable mission exits 2 in one line (M2)", () => {
    const repo = initRepo();
    const dir = makeMission(repo, 1);
    writeFileSync(join(dir, "mission.yaml"), "name: [unclosed\n");
    const r = run("gate-record.mjs", [dir, "--verdict", "red", "--qa", "0/1", "--still-open", "0"]);
    expect(r.code).toBe(2);
    expect(r.err.trim()).toMatch(/^gate-record: cannot read .*mission\.yaml: [^\n]+$/);
  });

  it("git missing: says so, not 'not a git repository' (H3)", () => {
    const repo = initRepo();
    const dir = makeMission(repo, 1);
    commitAll(repo);
    const empty = join(tmp, "empty");
    mkdirSync(empty);
    const r = spawnSync(process.execPath, [join(SCRIPTS, "gate-record.mjs"), dir, "--verdict", "green", "--qa", "1/1", "--still-open", "0"], {
      encoding: "utf8",
      env: { ...process.env, PATH: empty },
    });
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/git was not found on PATH/);
  });
});

describe("gate-checks.mjs", () => {
  /** A repo with a committed AGENTS.md (the lanes text given) and a mission; HEAD is clean. */
  function setup(lanes: string | null): { repo: string; dir: string } {
    const repo = initRepo();
    if (lanes !== null) writeFileSync(join(repo, "AGENTS.md"), `# Agents\n\n## Test lanes\n\n- fast: \`true\`\n${lanes}\n`);
    const dir = makeMission(repo, 1);
    commitAll(repo);
    return { repo, dir };
  }
  const record = (dir: string) => guard.latestRecord(notesOf(dir), "Gate checks");

  it("writes a green record for a passing lane", () => {
    const { repo, dir } = setup('- coverage: `node -e "process.exit(0)"`');
    const head = git(repo, "rev-parse", "HEAD").trim();
    const r = run("gate-checks.mjs", [dir]);
    expect(r.code).toBe(0);
    const rec = record(dir);
    expect(rec?.fields.verdict).toBe("green");
    expect(rec?.fields.commit).toBe(head);
    expect(rec?.lines).toContain("Exit: 0");
    expect(rec?.lines).toContain("Parked: 0 unsigned");
    expect(rec?.lines).toContain('Lane: coverage `node -e "process.exit(0)"`');
  });

  it("accepts the mission.yaml path", () => {
    const { dir } = setup('- coverage: `true`');
    expect(run("gate-checks.mjs", [join(dir, "mission.yaml")]).code).toBe(0);
  });

  it("records red for a failing lane", () => {
    const { dir } = setup('- coverage: `node -e "process.exit(4)"`');
    expect(run("gate-checks.mjs", [dir]).code).toBe(1);
    const rec = record(dir);
    expect(rec?.fields.verdict).toBe("red");
    expect(rec?.lines).toContain("Exit: 4");
  });

  it("warns and skips the lane when AGENTS.md declares no lanes", () => {
    const repo = initRepo();
    writeFileSync(join(repo, "AGENTS.md"), "# Agents\n\nRun the tests. The test lanes are fine; coverage: 80%.\n\n## Test lanes we dropped\n\nNone.\n");
    const dir = makeMission(repo, 1);
    commitAll(repo);
    const r = run("gate-checks.mjs", [dir]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("warning");
    const rec = record(dir);
    expect(rec?.fields.verdict).toBe("green");
    expect(rec?.lines).toContain("Lane: none, no coverage lane in AGENTS.md § Test lanes");
    expect(rec?.lines).toContain("Exit: skipped");
  });

  const T = "## Test lanes\n- fast: true\n- coverage: ";
  it.each([
    ["no coverage line", "## Test lanes\n- fast: true\n", /no `coverage: <command>` line/],
    ["an empty coverage command", `${T}\`\`\n`, /no `coverage: <command>` line/],
    ["a <placeholder>", `${T}\`pnpm --filter <pkg> coverage\`\n`, /holds the placeholder <pkg>/],
    ["redirections that read as a placeholder (N3)", `${T}false <in>out\n`, /holds the placeholder <in>/],
    ["a fenced example first (N4d)", "## Test lanes\n\n```\ncoverage: <cmd>\n```\n\n- fast: true\n- coverage: false\n", /holds the placeholder <cmd>/],
    ["a fence above that never closes (N4b)", `1. Run:\n   \`\`\`sh\n   npm ci\n    \`\`\`\n\n${T}false\n`, /inside a code block/],
    ["~~~note~~~ above (N4c)", `~~~note~~~\n\n${T}false\n`, /inside a code block/],
    ["an h3 heading", `#${T}false\n`, /not a plain `## Test lanes` heading/],
    ["a heading with a colon", "## Test lanes:\n- coverage: false\n", /not a plain `## Test lanes` heading/],
    ["two spaces in the heading", "## Test  lanes\n- coverage: false\n", /not a plain/],
    ["a non-breaking space in the heading", "## Test\u00a0lanes\n- coverage: false\n", /not a plain/],
    ["a byte-order mark before the heading", "\uFEFF## Test lanes\n- coverage: false\n", /byte-order mark/],
    ["more words in the heading", "## Test lanes (CI)\n- coverage: false\n", /not a plain/],
    ["a numbered heading", "## 5. Test lanes\n- coverage: false\n", /not a plain/],
    ["a section number", "## 5.2 Test lanes\n- coverage: false\n", /not a plain/],
    ["a bold heading", "## **Test lanes**\n- coverage: false\n", /not a plain/],
    ["a quoted heading", "> ## Test lanes\n> - coverage: false\n", /not a plain/],
    ["no space after the marks", "##Test lanes\n- coverage: false\n", /not a plain/],
    ["an underlined heading", "Test lanes\n----------\n- coverage: false\n", /not a plain/],
  ])("is red when the lane is declared but cannot run: %s", (_n, agents, why) => {
    const repo = initRepo();
    writeFileSync(join(repo, "AGENTS.md"), `# Agents\n\n${agents}`);
    const dir = makeMission(repo, 1);
    commitAll(repo);
    const r = run("gate-checks.mjs", [dir]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(why);
    const rec = record(dir);
    expect(rec?.fields.verdict).toBe("red");
    expect(rec?.fields.lane).toMatch(/^not runnable: /);
    expect(rec?.lines).toContain("Exit: skipped");
    expect(rec?.lines).toContain("Parked: 0 unsigned");
  });

  it("a heading with a long run of digits does not hang the heading search", () => {
    const repo = initRepo();
    writeFileSync(join(repo, "AGENTS.md"), `# ${"1".repeat(5000)} x\n`);
    const dir = makeMission(repo, 1);
    commitAll(repo);
    const r = spawnSync("node", [join(SCRIPTS, "gate-checks.mjs"), dir], { encoding: "utf8", timeout: 8000 });
    expect(r.status).toBe(0);
  }, 10000);

  it("keeps the backticks that belong to the command (N5)", () => {
    const { dir } = setup("- coverage: test -n `echo ok`");
    expect(run("gate-checks.mjs", [dir]).code).toBe(0);
    expect(record(dir)?.lines).toContain("Exit: 0");
  });

  it("skips the lane when AGENTS.md is missing", () => {
    const { dir } = setup(null);
    const r = run("gate-checks.mjs", [dir]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("warning");
  });

  it("a list-item fence above the section does not hide the coverage lane (I-2)", () => {
    const repo = initRepo();
    writeFileSync(join(repo, "AGENTS.md"), "# Agents\n\n- build:\n- ```\n  make\n  ```\n\n## Test lanes\n\n- fast: `true`\n- coverage: `false`\n");
    const dir = makeMission(repo, 1);
    commitAll(repo);
    const r = run("gate-checks.mjs", [dir]);
    expect(r.code).toBe(1);
    expect(record(dir)?.lines).toEqual(expect.arrayContaining(["Verdict: red", "Lane: coverage `false`", "Exit: 1"]));
  });

  it("counts more than 1 MiB of parked tests instead of reporting an error (M-1)", () => {
    const repo = initRepo();
    const skip = "it." + "skip";
    const count = 9000;
    writeFileSync(join(repo, "x.test.ts"), `${skip}("${"a".repeat(90)}", () => {});\n`.repeat(count));
    const dir = makeMission(repo, 1);
    commitAll(repo);
    const r = run("gate-checks.mjs", [dir]);
    expect(r.code).toBe(1);
    expect(record(dir)?.lines).toContain(`Parked: ${count} unsigned`);
  });

  it("is red when a committed test is parked", () => {
    const repo = initRepo();
    const skip = "it." + "skip"; // built at run time so the repo's own parked-test scan does not flag this file
    writeFileSync(join(repo, "x.test.ts"), `${skip}("a", () => {});\n`);
    const dir = makeMission(repo, 1);
    commitAll(repo);
    const r = run("gate-checks.mjs", [dir]);
    expect(r.code).toBe(1);
    const rec = record(dir);
    expect(rec?.fields.verdict).toBe("red");
    expect(rec?.lines).toContain("Parked: 1 unsigned");
  });

  it("is red with a Note when the lane commits new code", () => {
    const { dir } = setup(`- coverage: \`sh -c 'echo x > new.txt && git add new.txt && git -c core.hooksPath=/dev/null -c user.email=t@e.com -c user.name=T commit -q -m n'\``);
    const r = run("gate-checks.mjs", [dir]);
    expect(r.code).toBe(1);
    const rec = record(dir);
    expect(rec?.fields.verdict).toBe("red");
    expect(rec?.lines).toContain("Note: the code changed during the run");
  });

  it("runs the parked-test scan with its own node, not the one on PATH", () => {
    const { dir } = setup('- coverage: `true`');
    // No node on this PATH (git and sh stay reachable in /usr/bin and /bin).
    const r = spawnSync(process.execPath, [join(SCRIPTS, "gate-checks.mjs"), dir], {
      encoding: "utf8",
      env: { ...process.env, PATH: "/usr/bin:/bin" },
    });
    expect(r.status).toBe(0);
    expect(record(dir)?.lines).toContain("Parked: 0 unsigned");
  });

  it("refuses on a dirty tracked file and writes nothing", () => {
    const { repo, dir } = setup('- coverage: `true`');
    writeFileSync(join(repo, "src.txt"), "two\n");
    const r = run("gate-checks.mjs", [dir]);
    expect(r.code).toBe(3);
    expect(r.err).toContain("commit or stash");
    expect(notesOf(dir)).not.toContain("Gate checks");
  });

  it("refuses outside a git repository", () => {
    const dir = makeMission(join(tmp, "plain"), 1);
    expect(run("gate-checks.mjs", [dir]).code).toBe(3);
  });

  it("a redirection is not a placeholder: the lane runs and comes out red (C3)", () => {
    const { dir } = setup("- coverage: `false < /dev/null 2>&1`");
    const r = run("gate-checks.mjs", [dir]);
    expect(r.code).toBe(1);
    expect(notesOf(dir)).toMatch(/Verdict: red\nCommit: [0-9a-f]{40}\nLane: coverage `false < \/dev\/null 2>&1`\nExit: 1/);
  });

  it("an input redirection with no closing > runs (C3)", () => {
    const repo = initRepo();
    writeFileSync(join(repo, "AGENTS.md"), "# Agents\n\n## Test lanes\n\n- fast: `true`\n- coverage: `cat <in.txt`\n");
    writeFileSync(join(repo, "in.txt"), "hi\n");
    const dir = makeMission(repo, 1);
    commitAll(repo);
    expect(run("gate-checks.mjs", [dir]).code).toBe(0);
    expect(notesOf(dir)).toContain("Exit: 0");
  });

  it("reads the mission before the lane; bad YAML exits 2 in one line (M2)", () => {
    const { dir } = setup("- coverage: `echo LANE_RAN`");
    writeFileSync(join(dir, "mission.yaml"), "name: [unclosed\n");
    commitAll(dir);
    const r = run("gate-checks.mjs", [dir]);
    expect(r.code).toBe(2);
    expect(r.out).not.toContain("LANE_RAN");
    expect(r.err).toMatch(/^gate-checks: cannot read .*mission\.yaml: /);
    expect(r.err.trim().split("\n")).toHaveLength(1);
  });

  it("a mission deleted during the lane exits 2 and writes nothing (M2)", () => {
    const repo = initRepo();
    const dir0 = makeMission(repo, 1);
    writeFileSync(join(repo, "AGENTS.md"), `# Agents\n\n## Test lanes\n\n- fast: \`true\`\n- coverage: \`rm ${join(dir0, "mission.yaml")}\`\n`);
    commitAll(repo);
    const r = run("gate-checks.mjs", [dir0]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/^gate-checks: cannot read /m);
    expect(r.err).not.toMatch(/\n\s+at /);
    expect(existsSync(join(dir0, "mission.yaml"))).toBe(false);
  });

  it("a lane that makes mission.yaml unparseable exits 2 and leaves the file as the lane left it (M2)", () => {
    const repo = initRepo();
    const dir0 = makeMission(repo, 1);
    const file = join(dir0, "mission.yaml");
    writeFileSync(join(repo, "AGENTS.md"), `# Agents\n\n## Test lanes\n\n- fast: \`true\`\n- coverage: \`printf 'name: [unclosed\\n' > ${file}\`\n`);
    commitAll(repo);
    const r = run("gate-checks.mjs", [dir0]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/^gate-checks: cannot read .*mission\.yaml: /m);
    expect(readFileSync(file).equals(Buffer.from("name: [unclosed\n"))).toBe(true);
  });

  it("a FIFO AGENTS.md is not read, and the record is red (H5)", () => {
    const repo = initRepo();
    execFileSync("mkfifo", [join(repo, "AGENTS.md")]);
    const dir = makeMission(repo, 1);
    git(repo, "add", ".octobots");
    git(repo, "commit", "-q", "-m", "m");
    const r = spawnSync("node", [join(SCRIPTS, "gate-checks.mjs"), dir], { encoding: "utf8", timeout: 8000 });
    expect(r.status).toBe(1);
    expect(notesOf(dir)).toMatch(/Verdict: red\n[^\n]+\nLane: not runnable: AGENTS\.md is not a readable regular file of at most 1 MiB\nExit: skipped/);
  }, 10000);

  it.each([
    ["larger than 1 MiB", (f: string) => writeFileSync(f, `## Test lanes\n- fast: true\n- coverage: false\n\n${"x".repeat(1024 * 1024)}`)],
    ["a broken link", (f: string) => symlinkSync("nowhere.md", f)],
  ])("is red when AGENTS.md is %s", (_n, make) => {
    const repo = initRepo();
    make(join(repo, "AGENTS.md"));
    const dir = makeMission(repo, 1);
    commitAll(repo);
    expect(run("gate-checks.mjs", [dir]).code).toBe(1);
    expect(record(dir)?.fields.lane).toMatch(/^not runnable: AGENTS\.md is not a readable/);
  });

  describe("a workspace in a subfolder of the repository", () => {
    function sub(app: string | null, root: string | null): string {
      const repo = initRepo();
      mkdirSync(join(repo, "app"));
      if (app !== null) writeFileSync(join(repo, "app", "AGENTS.md"), app);
      if (root !== null) writeFileSync(join(repo, "AGENTS.md"), root);
      const dir = makeMission(join(repo, "app"), 1);
      commitAll(repo);
      return dir;
    }
    it("runs the lane of the AGENTS.md beside the board, in its folder, not the root's", () => {
      const dir = sub("## Test lanes\n- coverage: test -d .octobots\n", "## Test lanes\n- coverage: false\n");
      expect(run("gate-checks.mjs", [dir]).code).toBe(0);
      expect(record(dir)?.lines).toContain("Lane: coverage `test -d .octobots`");
    });
    it("falls back to the repo root's when the one beside the board declares no lanes", () => {
      const dir = sub("# App\n", "## Test lanes\n- coverage: false\n");
      expect(run("gate-checks.mjs", [dir]).code).toBe(1);
      expect(record(dir)?.lines).toContain("Lane: coverage `false`");
    });
  });

  it("keeps scan-parked's reason when Parked is error (M3)", () => {
    const { dir } = setup("- coverage: `true`");
    const copy = join(tmp, "skills", "mission-planner", "scripts");
    cpSync(SCRIPTS, copy, { recursive: true });
    const r = spawnSync("node", [join(copy, "gate-checks.mjs"), dir], { encoding: "utf8" });
    expect(r.status).toBe(1);
    const notes = notesOf(dir);
    expect(notes).toMatch(/Parked: error\nNote: scan-parked: [^\n]+/);
    expect(r.stderr).toMatch(/scan-parked: /);
  });

  it("git missing: says so, not 'not a git repository' (H3)", () => {
    const { dir } = setup("- coverage: `true`");
    const empty = join(tmp, "empty");
    mkdirSync(empty);
    const r = spawnSync(process.execPath, [join(SCRIPTS, "gate-checks.mjs"), dir], { encoding: "utf8", env: { ...process.env, PATH: empty } });
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/git was not found on PATH/);
  });

  it("exits 2 without a path or on a missing one", () => {
    expect(run("gate-checks.mjs", []).code).toBe(2);
    expect(run("gate-checks.mjs", [join(tmp, "nope")]).code).toBe(2);
  });
});

describe("a board not named .octobots (add-campaign.js --root board)", () => {
  it("gate-checks is green, gate-record writes, and set-status done then passes", () => {
    const repo = initRepo();
    const boardRoot = join(repo, "board");
    mkdirSync(boardRoot, { recursive: true });
    const c = createCampaign(boardRoot, { name: "Q4" });
    const m = createMission(boardRoot, c.id, { title: "M1 - Guard", acceptanceCriteria: "- [ ] criterion 1" });
    setCriterion(boardRoot, "mission", m.id, 1, true);
    const dir = join(boardRoot, m.folderPath);
    commitAll(repo);
    const checks = run("gate-checks.mjs", [dir]);
    expect(checks.code).toBe(0);
    const rec = run("gate-record.mjs", [dir, "--verdict", "green", "--qa", "1/1", "--still-open", "0"]);
    expect(rec.err).not.toContain("refusing");
    expect(rec.code).toBe(0);
    const done = run("set-status.js", [dir, "M1 - Guard", "done"]);
    expect(done.err).toBe("");
    expect(done.code).toBe(0);
    expect(done.out).toContain('octobots: status mission "M1 - Guard"');
    expect(done.out).toContain("-> done");
  });
});

describe("fences in the notes (C-1, I-1)", () => {
  const TITLE = "M1 - Guard";
  /** A committed mission with its one criterion ticked: only the two records are missing for done. */
  function ready(): { dir: string; head: string } {
    const repo = initRepo();
    const dir = makeMission(repo, 1);
    expect(run("set-criterion.js", [dir, "check", "1"]).code).toBe(0);
    return { dir, head: commitAll(repo) };
  }
  /** Add `text` to the end of the mission's notes, as an agent does through entity-io.mjs. */
  function addNote(dir: string, text: string): void {
    const file = join(dir, "mission.yaml");
    const fields = entityIo.readEntity(file, "yaml");
    fields.notes = fields.notes ? `${fields.notes}\n\n${text}` : text;
    writeFileSync(file, entityIo.dumpEntity("mission", fields));
  }
  const greenRecords = (dir: string): void => {
    expect(run("gate-checks.mjs", [dir]).code).toBe(0);
    expect(run("gate-record.mjs", [dir, "--verdict", "green", "--qa", "1/1", "--still-open", "0"]).code).toBe(0);
  };
  const done = (dir: string, ...more: string[]) => run("set-status.js", [dir, TITLE, "done", ...more]);
  const statusLine = (dir: string): string | undefined => /^status: .*$/m.exec(readFileSync(join(dir, "mission.yaml"), "utf8"))?.[0];

  const TEXTS: [string, string][] = [
    ["a fence opened on a list item", "- re-ran QA:\n- ```\n  2 failed\n  ```"],
    ["an unclosed fence", "```\n2 failed"],
    ["a line starting with inline code in three backticks", "```pnpm test``` fails"],
  ];

  it.each(TEXTS)("green records, then %s, then a red record: done is refused", (_n, text) => {
    const { dir } = ready();
    greenRecords(dir);
    addNote(dir, text);
    expect(run("gate-record.mjs", [dir, "--verdict", "red", "--qa", "0/1", "--still-open", "1"]).code).toBe(0);
    const r = done(dir);
    expect(r.code).toBe(3);
    expect(r.err).toContain("its Verdict is red, not green");
    expect(statusLine(dir)).toBe("status: draft");
  });

  it.each(TEXTS)("%s, then green records: done is reached", (_n, text) => {
    const { dir } = ready();
    addNote(dir, text);
    greenRecords(dir);
    const r = done(dir);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(statusLine(dir)).toBe("status: done");
  });

  it.each(TEXTS)("a red Gate checks record after %s beats the earlier green", (_n, text) => {
    const { dir } = ready();
    greenRecords(dir);
    addNote(dir, text);
    // The copied scripts have no mission-execution sibling, so the parked-test scan fails: a red record on the same commit.
    const copy = join(tmp, "skills", "mission-planner", "scripts");
    cpSync(SCRIPTS, copy, { recursive: true });
    expect(spawnSync("node", [join(copy, "gate-checks.mjs"), dir], { encoding: "utf8" }).status).toBe(1);
    const r = done(dir);
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/the latest Gate checks record \([^)]+\) is red, not green/);
  });

  it("example records inside a four-backtick block that holds a three-backtick block are no records (I-1)", () => {
    const { dir, head } = ready();
    const at = "2026-11-27T10:00:00Z";
    const example = [
      "````md", "```",
      `## Gate checks (${at})`, "Verdict: green", `Commit: ${head}`, "",
      `## Completion gate (${at})`, "Verdict: green", `Commit: ${head}`, "QA: 1/1 criteria passed", "Review: stillOpen=0",
      "```", "````",
    ].join("\n");
    addNote(dir, example);
    const r = done(dir);
    expect(r.code).toBe(3);
    expect(r.err).toContain("no Gate checks record in the mission notes");
    expect(r.err).toContain("no Completion gate record in the mission notes");
  });

  it("an override forced onto notes with an open fence is recorded outside it", () => {
    const { dir } = ready();
    addNote(dir, "```\n2 failed");
    expect(done(dir, "--force=shipping anyway").code).toBe(0);
    expect(notesOf(dir)).toMatch(/^```\n2 failed\n```\n\n## Completion gate overridden \([^)]+\)\nshipping anyway\nFailed: /);
    expect(done(dir).err).toBe(""); // the at-rest check sees the override
  });

  it("an at-rest override on notes with an open fence is recorded outside it", () => {
    const { dir } = ready();
    addNote(dir, "~~~~\n2 failed");
    const file = join(dir, "mission.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace(/^status: .*$/m, "status: done"));
    expect(done(dir).err).toContain("no green Completion gate record");
    expect(done(dir, "--force=closed by hand").code).toBe(0);
    expect(notesOf(dir)).toMatch(/^~~~~\n2 failed\n~~~~\n\n## Completion gate overridden \(/);
    expect(done(dir).err).toBe("");
  });

  it("a plan-review override on notes with an open fence is recorded outside it", () => {
    const { dir } = ready();
    addNote(dir, "```\n2 failed");
    expect(run("set-status.js", [dir, TITLE, "executing", "--force=urgent"]).code).toBe(0);
    expect(notesOf(dir)).toMatch(/^```\n2 failed\n```\n\n## Plan review overridden \([^)]+\)\nurgent$/);
  });

  it.each([["without --force", []], ["with --force", ["--force=anyway"]]])(
    "checks that cannot run exit 2 in one line and write nothing, %s (I-3)",
    (_n, force) => {
      const { dir } = ready();
      rmSync(join(dir, "tasks"), { recursive: true, force: true });
      writeFileSync(join(dir, "tasks"), "not a folder\n");
      const before = readFileSync(join(dir, "mission.yaml"), "utf8");
      const r = run("set-status.js", [join(dir, "..", ".."), TITLE, "done", ...force]);
      expect(r.code).toBe(2);
      expect(r.err.trim()).toMatch(/^set-status: cannot check [^\n]+: ENOTDIR[^\n]*$/);
      expect(r.err).toContain(dir);
      expect(r.out).toBe("");
      expect(readFileSync(join(dir, "mission.yaml"), "utf8")).toBe(before);
    },
  );
});
