import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installTokenomics } from "../src/host/octobots-tokenomics.js";
import { mkdtempClean } from "./fixtures/tmpdir.js";

const PACK = join(dirname(fileURLToPath(import.meta.url)), "..", "resources", "octobots-pack");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
const git = (cwd: string, ...args: string[]): void => {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, env, stdio: "ignore" });
};

/** A workspace with the tokenomics CLI installed, optionally a git repo with an origin. */
function workspace(opts: { origin?: string; factory?: string } = {}): string {
  const repo = join(mkdtempClean("tok-factory-"), "My_App");
  mkdirSync(repo);
  if (opts.origin) {
    git(repo, "init", "-q");
    git(repo, "remote", "add", "origin", opts.origin);
  }
  prepare(repo);
  if (opts.factory !== undefined) writeFileSync(factoryFile(repo), opts.factory);
  return repo;
}

function prepare(repo: string): void {
  installTokenomics(PACK, repo);
  const raw = join(repo, ".octobots", "tokenomics", "raw");
  mkdirSync(raw, { recursive: true });
  writeFileSync(join(raw, "segments.jsonl"), "");
}

const factoryFile = (repo: string): string => join(repo, ".octobots", "tokenomics", "factory.json");

function rollup(repo: string): { id: string; name: string; stderr: string } {
  const tok = join(repo, ".octobots", "tokenomics");
  const r = spawnSync(process.execPath, [join(tok, "rollup.mjs"), "--project-dir", repo, "--no-gh", "--quiet"], { encoding: "utf8", env });
  expect(r.status, r.stderr).toBe(0);
  const runs = JSON.parse(readFileSync(join(tok, "runs.json"), "utf8"));
  return { id: runs.factory_id, name: runs.factory_name, stderr: r.stderr };
}

describe("tokenomics factory identity", () => {
  it.each([
    "https://github.com/Acme/Web.App.git",
    "git@github.com:Acme/Web.App.git",
    "ssh://git@github.com/Acme/Web.App",
    "https://github.com/Acme/Web.App.git/",
    "https://someone:s3cret@github.com/Acme/Web.App.git",
  ])("defaults to the origin repository: %s", (origin) => {
    expect(rollup(workspace({ origin }))).toEqual({ id: "acme-web-app", name: "Acme/Web.App", stderr: "" });
  });

  it("falls back to the folder name without an origin", () => {
    expect(rollup(workspace())).toEqual({ id: "my-app", name: "My_App", stderr: "" });
  });

  it("names the main checkout, not the worktree, when there is no origin", () => {
    const main = join(mkdtempClean("tok-factory-wt-"), "main-app");
    const wt = join(dirname(main), "some-branch");
    mkdirSync(main);
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "seed");
    git(main, "worktree", "add", "-q", wt);
    prepare(wt);
    expect(rollup(wt)).toMatchObject({ id: "main-app", name: basename(main) });
  });

  it("factory.json sets both fields, and the report shows them", () => {
    const repo = workspace({ origin: "https://github.com/acme/web.git", factory: '{"factory_id":" team-x ","factory_name":"Team X"}' });
    expect(rollup(repo)).toEqual({ id: "team-x", name: "Team X", stderr: "" });
    const tok = join(repo, ".octobots", "tokenomics");
    const r = spawnSync(process.execPath, [join(tok, "render.mjs"), "--project-dir", repo, "--quiet"], { encoding: "utf8", env });
    expect(r.status, r.stderr).toBe(0);
    const html = readFileSync(join(tok, "report.html"), "utf8");
    expect(html).toContain("<title>Factory Tokenomics — Team X</title>");
    expect(html).toContain("<code>team-x</code>");
  });

  it("factory.json may set one field; the other keeps its default", () => {
    const repo = workspace({ origin: "https://github.com/acme/web.git", factory: '{"factory_name":"Team X"}' });
    expect(rollup(repo)).toEqual({ id: "acme-web", name: "Team X", stderr: "" });
  });

  it.each([
    ["malformed JSON", "{"],
    ["not an object", "null"],
    ["an array", "[]"],
    ["an empty value", '{"factory_id":"  "}'],
    ["a non-string value", '{"factory_name":7}'],
  ])("warns and uses the default for %s", (_name, factory) => {
    const repo = workspace({ origin: "https://github.com/acme/web.git", factory });
    const out = rollup(repo);
    expect(out).toMatchObject({ id: "acme-web", name: "acme/web" });
    expect(out.stderr).toContain("WARNING ignoring");
    expect(out.stderr).toContain(factoryFile(repo));
    expect(out.stderr).not.toMatch(/\n\s+at /);
  });

  it("a pack install neither ships factory.json nor touches the workspace's own", () => {
    const repo = workspace();
    expect(existsSync(factoryFile(repo))).toBe(false);
    writeFileSync(factoryFile(repo), '{"factory_id":"mine"}\n');
    installTokenomics(PACK, repo);
    expect(readFileSync(factoryFile(repo), "utf8")).toBe('{"factory_id":"mine"}\n');
  });

  it("no pipeline script names one particular organisation's factory", () => {
    for (const f of ["rollup.mjs", "render.mjs"]) {
      expect(readFileSync(join(PACK, "tokenomics", f), "utf8"), f).not.toMatch(/aquanautica/i);
    }
  });
});
