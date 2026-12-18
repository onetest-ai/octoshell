// A pending.json older than the installed pack is stale. The installer always rewrites the record to
// its own version, so an older one means the pack arrived another way (say, a git merge of a branch
// where it was installed) and its reconciles no longer apply. The installed pack's version is the
// marker in .octobots/hooks/primer.mjs, which every install writes (the rule doctor.js already uses).
// Every pack reader goes through pending-io.mjs readPending, so the rule lives there once.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createCampaign } from "../src/write.js";

const PACK = resolve(__dirname, "../../../apps/vscode-extension/resources/octobots-pack");
const SCRIPTS = join(PACK, "skill/mission-planner/scripts");
const IO = pathToFileURL(join(SCRIPTS, "pending-io.mjs")).href;
const CASES = resolve(__dirname, "../../../apps/vscode-extension/test/fixtures/pending-cases.json");
const VALID_V57 = (JSON.parse(readFileSync(CASES, "utf8")) as { cases: Array<{ name: string; text: string }> }).cases.find((c) => c.name === "valid")!.text;
const SKILLS = ["mission-planner", "mission-execution", "mission-completion-gate", "knowledge-explorer", "octobots-doctor"];

let ws: string;
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "stale-pending-"));
  mkdirSync(join(ws, ".octobots", "pack-updates"), { recursive: true });
  writeFileSync(join(ws, ".octobots", "pack-updates", "pending.json"), VALID_V57);
});
afterEach(() => rmSync(ws, { recursive: true, force: true }));

function primer(v: number): void {
  mkdirSync(join(ws, ".octobots", "hooks"), { recursive: true });
  writeFileSync(join(ws, ".octobots", "hooks", "primer.mjs"), `// octobots-pack-version: ${v}\n`);
}
function skills(v: number): void {
  for (const s of SKILLS) {
    mkdirSync(join(ws, ".claude", "skills", s), { recursive: true });
    writeFileSync(join(ws, ".claude", "skills", s, "SKILL.md"), `---\nname: ${s}\nversion: ${v}\n---\n`);
  }
}
const readPending = (): { state: string; installedVersion?: number; record?: { packVersion: number } } =>
  JSON.parse(execFileSync("node", ["--input-type=module", "-e", `import * as io from ${JSON.stringify(IO)}; console.log(JSON.stringify(io.readPending(process.argv[1])));`, ws], { encoding: "utf8" }));

describe("pending-io.mjs readPending: staleness", () => {
  it("is stale when the record is older than the installed primer", () => {
    primer(68);
    expect(readPending()).toMatchObject({ state: "stale", installedVersion: 68, record: { packVersion: 57 } });
  });

  it("is ok when the record matches the installed primer", () => {
    primer(57);
    expect(readPending()).toMatchObject({ state: "ok", record: { packVersion: 57 } });
  });

  it("is ok when no primer is installed, or the primer is older (itself pending)", () => {
    expect(readPending().state).toBe("ok");
    primer(50);
    expect(readPending().state).toBe("ok");
  });
});

describe("doctor.js with a stale pending.json", () => {
  function findings() {
    const home = mkdtempSync(join(tmpdir(), "doctor-home-"));
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.CLAUDE_CONFIG_DIR;
    try {
      const r = spawnSync("node", [join(SCRIPTS, "doctor.js"), "--root", ws, "--json"], { encoding: "utf8", env });
      return (JSON.parse(r.stdout) as { findings: Array<{ level: string; area: string; msg: string; fix?: string }> }).findings;
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  it("warns that it is stale and compares the pack without it", () => {
    primer(68);
    skills(68);
    const f = findings().filter((x) => x.area === "pack");
    expect(f).toContainEqual({
      level: "warn",
      area: "pack",
      msg: ".octobots/pack-updates/pending.json is from v57, older than the installed pack (v68): stale, its reconciles no longer apply",
      fix: 'delete .octobots/pack-updates/pending.json, or run "Octobots: Install Octobots Pack" in this checkout',
    });
    expect(f.filter((x) => x.level === "fail")).toEqual([]);
    expect(f).toContainEqual({ level: "ok", area: "pack", msg: "5 skills installed at v68" });
    expect(f.some((x) => x.msg.startsWith("pack reconcile pending"))).toBe(false);
  });
});

describe("validate.js with a stale pending.json", () => {
  it("prints one stale line, never the old reconciles", () => {
    primer(68);
    const c = createCampaign(join(ws, ".octobots"), { name: "Alpha" });
    const r = spawnSync("node", [join(SCRIPTS, "validate.js"), join(ws, ".octobots", c.folderPath, "campaign.yaml")], { cwd: ws, encoding: "utf8" });
    const out = `${r.stdout}${r.stderr}`;
    expect(out).toContain("warning: .octobots/pack-updates/pending.json is from v57, older than the installed pack (v68): stale");
    expect(out).not.toContain("pack reconcile pending");
  });
});

describe("pack-reconcile.mjs with a stale pending.json", () => {
  it("refuses, saying the record is stale", () => {
    primer(68);
    const r = spawnSync("node", [join(PACK, "skill/octobots-doctor/scripts/pack-reconcile.mjs"), "list", "--root", ws], { encoding: "utf8" });
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("is from v57, older than the installed pack (v68): stale");
  });
});
