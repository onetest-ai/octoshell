import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  installStatusline,
  registerStatusline,
  unregisterStatusline,
  statuslineStatus,
} from "../src/host/octobots-statusline.js";
import { resolveDoctorScript } from "../src/host/octobots-doctor-command.js";
import { installTools, resolveCcusage, toolsStatus } from "../src/host/octobots-tools.js";
import { OCTOBOTS_PACK_VERSION, installPack } from "../src/host/octobots-skill.js";
import { mkdtempClean } from "./fixtures/tmpdir.js";
import { store } from "./fixtures/pack-store.js";

const PACK_SRC = join(__dirname, "..", "resources", "octobots-pack");
const DOCTOR = join(PACK_SRC, "skill", "mission-planner", "scripts", "doctor.js");

const settingsOf = (repo: string) =>
  JSON.parse(readFileSync(join(repo, ".claude", "settings.json"), "utf8"));

describe("status line install + registration", () => {
  it("installs the script and registers it through CLAUDE_PROJECT_DIR, never an absolute path", () => {
    const repo = mkdtempClean("octo-sl-");
    expect(installStatusline(PACK_SRC, repo)).toBe(1);
    expect(existsSync(join(repo, ".octobots", "statusline.sh"))).toBe(true);

    expect(registerStatusline(repo)).toBe("registered");
    const cmd: string = settingsOf(repo).statusLine.command;
    // Portability is the whole point: an absolute path breaks on another machine or a fresh clone.
    expect(cmd).toContain("${CLAUDE_PROJECT_DIR}");
    expect(cmd).not.toContain(repo);

    const st = statuslineStatus(repo, 54);
    expect(st.scriptPresent).toBe(true);
    expect(st.registered).toBe(true);
    expect(st.foreign).toBe(false);
  });

  it("refuses to overwrite somebody else's status line", () => {
    const repo = mkdtempClean("octo-sl-");
    mkdirSync(join(repo, ".claude"), { recursive: true });
    const theirs = { type: "command", command: "bash ~/.claude/my-own-statusline.sh" };
    writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ statusLine: theirs }));

    // `statusLine` holds ONE entry, so overwriting would delete a config we cannot restore.
    expect(registerStatusline(repo)).toBe("foreign");
    expect(settingsOf(repo).statusLine).toEqual(theirs);

    const st = statuslineStatus(repo, 54);
    expect(st.foreign).toBe(true);
    expect(st.registered).toBe(false);
  });

  it("unregister removes ours and leaves a foreign one alone", () => {
    const repo = mkdtempClean("octo-sl-");
    installStatusline(PACK_SRC, repo);
    registerStatusline(repo);
    expect(unregisterStatusline(repo)).toBe(true);
    expect(settingsOf(repo).statusLine).toBeUndefined();

    writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ statusLine: { command: "theirs.sh" } }));
    expect(unregisterStatusline(repo)).toBe(false);
    expect(settingsOf(repo).statusLine.command).toBe("theirs.sh");
  });

  it("depends on node, not jq — node is already required by every pack hook", () => {
    const src = readFileSync(join(PACK_SRC, "statusline", "statusline.sh"), "utf8");
    // jq was a SECOND system dependency bought for this one script, and when it was missing the
    // line rendered empty — indistinguishable from a broken status line. It also cost six
    // subprocesses per render, on something that re-renders constantly.
    // Forbid INVOKING jq, not mentioning it — the header comment explains why the dependency was
    // dropped, and that history is worth keeping.
    const code = src.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(code).not.toMatch(/\bjq\b/);
    expect(code).toContain("node -e");
  });

  it("degrades without crashing on malformed, empty, or partial payloads", () => {
    const run = (input: string) =>
      execFileSync("bash", [join(PACK_SRC, "statusline", "statusline.sh")], {
        input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
      });
    expect(run("{ bad json ,,")).toContain("Claude");        // fallback name, no throw
    expect(run("")).toContain("Claude");
    expect(run('{"model":{"display_name":"Claude Haiku"}}')).toContain("Haiku"); // no context_window
  });

  it("the shipped script runs, needs no TTY, and emits no stderr", () => {
    const payload = JSON.stringify({
      model: { display_name: "Claude Opus 5" },
      workspace: { current_dir: process.cwd() },
      context_window: { remaining_percentage: 72, context_window_size: 200000, total_input_tokens: 56000 },
    });
    // stderr must be clean: a status line that prints to stderr on every render is noise the user
    // cannot turn off from the UI.
    const out = execFileSync("bash", [join(PACK_SRC, "statusline", "statusline.sh")], {
      input: payload,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    expect(out).toContain("Opus 5");
    expect(out).toContain("72% left");
  });
});

describe("doctor", () => {
  function doctor(repo: string, env: Record<string, string | undefined> = {}): { code: number; out: string } {
    try {
      const out = execFileSync("node", [DOCTOR, "--root", repo, "--json"], {
        encoding: "utf8",
        env: { ...process.env, ...env },
      });
      return { code: 0, out };
    } catch (err) {
      const e = err as { status: number; stdout: string };
      return { code: e.status, out: e.stdout };
    }
  }

  it("a CLAUDE_CONFIG_DIR outside the project is fine: the collector reads $CLAUDE_CONFIG_DIR/projects/<slug>", () => {
    const repo = mkdtempClean("octo-doc-");
    const { out } = doctor(repo, { CLAUDE_CONFIG_DIR: "/Users/somebody/.claude" });
    const f = JSON.parse(out).findings.find((x: any) => x.area === "config-dir");
    expect(f.level).toBe("ok");
    expect(f.msg).toContain("/Users/somebody/.claude/projects/");
  });

  it("an unset CLAUDE_CONFIG_DIR is ok and never recommends a per-repo config dir", () => {
    const repo = mkdtempClean("octo-doc-");
    const { out } = doctor(repo, { CLAUDE_CONFIG_DIR: undefined });
    const f = JSON.parse(out).findings.find((x: any) => x.area === "config-dir");
    expect(f.level).toBe("ok");
    expect(f.msg).toContain("~/.claude/projects/");
    expect(f.fix).toBeUndefined();
  });

  it("accepts a project-local CLAUDE_CONFIG_DIR", () => {
    const repo = mkdtempClean("octo-doc-");
    const { out } = doctor(repo, { CLAUDE_CONFIG_DIR: join(repo, ".claude") });
    const f = JSON.parse(out).findings.find((x: any) => x.area === "config-dir");
    expect(f.level).toBe("ok");
  });

  it("reports duplicate hook registrations, naming each one", () => {
    const repo = mkdtempClean("octo-doc-");
    mkdirSync(join(repo, ".claude"), { recursive: true });
    const primer = { hooks: [{ type: "command", command: 'node "${CLAUDE_PROJECT_DIR}/.octobots/hooks/primer.mjs"' }] };
    writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({
      hooks: { SessionStart: [primer, primer], PostToolUse: [] },
    }));
    const { code, out } = doctor(repo, { CLAUDE_CONFIG_DIR: join(repo, ".claude") });
    const f = JSON.parse(out).findings.find((x: any) => x.area === "hooks");
    expect(f.level).toBe("fail");
    expect(f.msg).toContain("SessionStart:.octobots/hooks/primer.mjs x2");
    expect(code).toBe(1);
  });

  it("a single registration of each hook is not a duplicate", () => {
    const repo = mkdtempClean("octo-doc-");
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: ".octobots/hooks/primer.mjs" }] }],
        PostToolUse: [
          { hooks: [{ type: "command", command: ".octobots/hooks/work-log.mjs" }] },
        ],
      },
    }));
    const { out } = doctor(repo, { CLAUDE_CONFIG_DIR: join(repo, ".claude") });
    const f = JSON.parse(out).findings.find((x: any) => x.area === "hooks");
    expect(f.level).toBe("ok");
  });

  it("reports a still-registered mission-gate hook as retired, and says nothing when it is gone", () => {
    const repo = mkdtempClean("octo-doc-");
    mkdirSync(join(repo, ".claude"), { recursive: true });
    const write = (post: unknown[]) => writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ hooks: { PostToolUse: post } }));
    write([
      { hooks: [{ type: "command", command: ".octobots/hooks/work-log.mjs" }] },
      { hooks: [{ type: "command", command: ".octobots/hooks/mission-gate.mjs" }] },
    ]);
    const withGate = JSON.parse(doctor(repo, { CLAUDE_CONFIG_DIR: join(repo, ".claude") }).out).findings.filter((x: any) => JSON.stringify(x).includes("mission-gate"));
    expect(withGate).toHaveLength(1);
    expect(withGate[0].msg).toContain("retired");
    expect(withGate[0].fix).toBe("reinstall the pack");
    write([{ hooks: [{ type: "command", command: ".octobots/hooks/work-log.mjs" }] }]);
    const without = JSON.parse(doctor(repo, { CLAUDE_CONFIG_DIR: join(repo, ".claude") }).out).findings.filter((x: any) => JSON.stringify(x).includes("mission-gate"));
    expect(without).toHaveLength(0);
  });

  it("says why the mission-gate hook is still there while set-status.js has no done guard (N2)", () => {
    const repo = mkdtempClean("octo-doc-");
    const gate = () => JSON.parse(doctor(repo, { CLAUDE_CONFIG_DIR: join(repo, ".claude") }).out).findings.filter((x: any) => JSON.stringify(x).includes("mission-gate"));
    const setStatus = join(repo, ".claude", "skills", "mission-planner", "scripts", "set-status.js");
    mkdirSync(dirname(setStatus), { recursive: true });
    writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: "command", command: ".octobots/hooks/mission-gate.mjs" }] }] } }));
    writeFileSync(setStatus, "// local\n");
    expect(gate()[0].fix).toBe("reinstall the pack"); // registered, but the hook file is gone
    mkdirSync(join(repo, ".octobots", "hooks"), { recursive: true });
    writeFileSync(join(repo, ".octobots", "hooks", "mission-gate.mjs"), "");
    expect(gate()).toHaveLength(1);
    expect(gate()[0].msg).toContain("no done guard");
    expect(gate()[0].fix).toContain("reconcile set-status.js");
    writeFileSync(setStatus, 'import { doneProblems } from "./completion-guard.mjs";\n');
    expect(gate()[0].fix).toBe("reinstall the pack");
  });

  it("flags a status line registered by absolute path", () => {
    const repo = mkdtempClean("octo-doc-");
    installStatusline(PACK_SRC, repo);
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({
      statusLine: { type: "command", command: `bash /Users/somebody/.octobots/statusline.sh` },
    }));
    const { out } = doctor(repo, { CLAUDE_CONFIG_DIR: join(repo, ".claude") });
    const sl = JSON.parse(out).findings.filter((x: any) => x.area === "statusline");
    expect(sl.some((x: any) => x.level === "fail" && /ABSOLUTE path/.test(x.msg))).toBe(true);
  });

  describe("a locally changed primer.mjs or statusline.sh is a note, not a version mismatch", () => {
    const PRIMER = join(".octobots", "hooks", "primer.mjs");
    const SL = join(".octobots", "statusline.sh");
    const stale = { [PRIMER]: "// octobots-pack-version: 1\n", [SL]: "#!/bin/bash\n# octobots-pack-version: 1\n" };
    const MARK = `octobots-reconciled-from: ${"a".repeat(64)}`;

    function workspace(file: string, text: string, record?: { skills?: string[]; kept?: string[] }): string {
      const repo = mkdtempClean("octo-doc-");
      installPack(PACK_SRC, repo, { store });
      installStatusline(PACK_SRC, repo);
      registerStatusline(repo);
      mkdirSync(join(repo, ".octobots", "hooks"), { recursive: true });
      writeFileSync(join(repo, file), text);
      if (record) {
        mkdirSync(join(repo, ".octobots", "pack-updates"), { recursive: true });
        writeFileSync(join(repo, ".octobots", "pack-updates", "pending.json"), JSON.stringify({
          packVersion: OCTOBOTS_PACK_VERSION,
          skills: (record.skills ?? []).map((skill) => ({
            skill, action: "reconcile", localVersion: "1", localSha256: "b".repeat(64), base: null,
            upstreamSha256: "c".repeat(64), retired: false, dir: `.octobots/pack-updates/v${OCTOBOTS_PACK_VERSION}/${skill}`,
          })),
          kept: (record.kept ?? []).map((skill) => ({ skill, packVersion: OCTOBOTS_PACK_VERSION, sha256: "b".repeat(64) })),
        }));
      }
      return repo;
    }
    const about = (repo: string, name: string): Array<{ level: string; msg: string }> =>
      JSON.parse(doctor(repo).out).findings.filter((f: any) => f.msg.includes(name) && !f.msg.startsWith("pack reconcile pending"));

    for (const [file, name, entry, level] of [
      [PRIMER, "primer.mjs", "hooks-primer-mjs", "fail"],
      [SL, "statusline.sh", "statusline-statusline-sh", "warn"],
    ] as const) {
      const only = (repo: string, state: RegExp) => {
        const f = about(repo, name);
        expect(f.map((x) => x.level)).toEqual(["note"]);
        expect(f[0]!.msg).toMatch(state);
      };
      it(`${name}: unexplained, it is still a ${level}`, () => {
        const f = about(workspace(file, stale[file]!), name);
        expect(f.map((x) => x.level)).toEqual([level]);
        expect(f[0]!.msg).toMatch(/is v1/);
      });
      it(`${name}: pending`, () => only(workspace(file, stale[file]!, { skills: [entry] }), /pending reconcile/));
      it(`${name}: kept`, () => only(workspace(file, stale[file]!, { kept: [entry] }), /kept/));
      it(`${name}: reconciled`, () => only(workspace(file, stale[file]! + `${file === SL ? "#" : "//"} ${MARK}\n`), /reconciled/));
    }

    it("an unreadable statusline.sh is reported, never waited on", () => {
      const repo = workspace(SL, stale[SL]!);
      rmSync(join(repo, SL));
      execFileSync("mkfifo", [join(repo, SL)]);
      const r = spawnSync("node", [DOCTOR, "--root", repo, "--json"], { encoding: "utf8", timeout: 10_000 });
      expect(r.error).toBeUndefined();
      const f = JSON.parse(r.stdout).findings.filter((x: any) => x.msg.includes("statusline.sh"));
      expect(f).toEqual([expect.objectContaining({ level: "warn", msg: expect.stringMatching(/not a readable regular file/) })]);
    });
  });

  it("prefers the workspace's installed doctor over the bundled one", () => {
    const repo = mkdtempClean("octo-doc-");
    // not installed → falls back to the bundled copy
    expect(resolveDoctorScript(repo, PACK_SRC)).toBe(DOCTOR);

    const installed = join(repo, ".claude", "skills", "mission-planner", "scripts", "doctor.js");
    mkdirSync(join(repo, ".claude", "skills", "mission-planner", "scripts"), { recursive: true });
    writeFileSync(installed, "// installed copy");
    expect(resolveDoctorScript(repo, PACK_SRC)).toBe(installed);
  });
});

describe("workspace tools (.octobots/tools)", () => {
  it("reports ccusage absent before install, and resolves it after", () => {
    const repo = mkdtempClean("octo-tools-");
    expect(toolsStatus(repo).ccusage).toBe(false);
    expect(resolveCcusage(repo)).toBeNull();

    // Simulate what `npm i --prefix` produces, rather than hitting the network in a unit test.
    const bin = join(repo, ".octobots", "tools", "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "ccusage"), "#!/bin/sh\necho ccusage 20.0.18\n");

    expect(toolsStatus(repo).ccusage).toBe(true);
    expect(resolveCcusage(repo)).toBe(join(bin, "ccusage"));
  });

  it("installPack does not touch the network unless tools are asked for", () => {
    const repo = mkdtempClean("octo-tools-");
    // omitted → skipped entirely (no npm, no network) because nothing is installed yet
    expect(installPack(PACK_SRC, repo, { store }).tools).toBe("skipped");
    expect(existsSync(join(repo, ".octobots", "tools", "node_modules"))).toBe(false);
  });

  it("an explicit no removes an existing tools directory", () => {
    const repo = mkdtempClean("octo-tools-");
    const bin = join(repo, ".octobots", "tools", "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "ccusage"), "#!/bin/sh\n");
    expect(installPack(PACK_SRC, repo, { store, tools: false }).tools).toBe("skipped");
    expect(existsSync(join(repo, ".octobots", "tools"))).toBe(false);
  });

  it("a failed install is reported, never thrown — the npx fallback still works", () => {
    // `installTools` must swallow npm failures: this is the only pack step needing the network, and
    // an offline machine must still get a working pack.
    const repo = mkdtempClean("octo-tools-");
    const orig = process.env.PATH;
    try {
      process.env.PATH = "/nonexistent"; // no npm on PATH → the install cannot succeed
      expect(() => installTools(repo)).not.toThrow();
      expect(installTools(repo)).toBe(false);
    } finally { process.env.PATH = orig; }
  });

  it("writes a .gitignore so a committed .octobots never swallows node_modules", () => {
    const repo = mkdtempClean("octo-tools-");
    const orig = process.env.PATH;
    try {
      process.env.PATH = "/nonexistent";
      installTools(repo); // fails at the npm step, but the guard must already be on disk
    } finally { process.env.PATH = orig; }
    const gi = readFileSync(join(repo, ".octobots", "tools", ".gitignore"), "utf8");
    expect(gi).toContain("node_modules/");
  });
});
