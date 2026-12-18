/**
 * Which task a segment is credited to, and which mission a delivery-ledger window names. Every case runs
 * through the pack's `rollup.mjs` and the extension's `rollup.ts` and must give the same result: the two
 * rollups are hand-kept copies of one contract.
 */
import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dump } from "js-yaml";
import { BoardModel } from "@octoshell/board";
import { rollup } from "../src/rollup.js";
import type { PriceTable } from "../src/prices.js";
import { jsonlSource } from "./helpers/jsonl-source.js";

const PACK = join(dirname(fileURLToPath(import.meta.url)), "../../../apps/vscode-extension/resources/octobots-pack");
const YAML = "skill/mission-planner/scripts/vendor/js-yaml.mjs";
const PRICES: PriceTable = {
  _source: "test",
  fetched_at: "2026-10-01",
  models: { cheap: { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 } },
};

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const write = (file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
};

/** Two campaigns that both have a T1.1 and a T1.2; only alpha has M2, M6 and M6b, only beta has M3 and T1.3. */
const BOARD: Record<string, Record<string, string[]>> = {
  alpha: { M1: ["T1.1", "T1.2"], M2: ["T2.1", "T2.2"], M6: ["T6.1"], M6b: ["T6b.1"] },
  beta: { M1: ["T1.1", "T1.2", "T1.3"], M3: ["T3.1"] },
};

interface Line { session: string; task: string; branch?: string }
interface Seg { session: string; branch: string; source?: string; at?: string }
interface Event { plan: string; level: string; ref: string; event: string; at: string }

function project(segments: Seg[], worklog: Line[], events: Event[] = []) {
  const root = mkdtempSync(join(tmpdir(), "tok-credit-"));
  dirs.push(root);
  const oct = join(root, ".octobots");
  for (const [slug, missions] of Object.entries(BOARD)) {
    write(join(oct, "campaigns", slug, "campaign.yaml"), dump({ name: slug, status: "draft" }));
    for (const [id, tasks] of Object.entries(missions)) {
      const mdir = join(oct, "campaigns", slug, "missions", `${id.toLowerCase()}-work`);
      write(join(mdir, "mission.yaml"), dump({ name: `${id} - Work`, status: "draft", description: "d" }));
      for (const t of tasks)
        write(join(mdir, "tasks", `${t.toLowerCase().replace(".", "-")}-x`, "task.yaml"), dump({ name: `${t} - Work`, status: "draft", description: "d" }));
    }
  }
  const tok = join(oct, "tokenomics");
  write(join(tok, "prices.json"), JSON.stringify(PRICES));
  write(join(tok, "raw/segments.jsonl"), segments.map((s, i) => JSON.stringify({
    segment_id: `seg${i}`, session_id: s.session, branch: s.branch, kind: "orchestrator", agent_type: null,
    ...(s.source ? { source: s.source } : {}),
    started_at: s.at ?? "2026-01-01T10:00:00Z", ended_at: s.at ?? "2026-01-01T10:00:00Z", turns: 1,
    tokens_by_model: { cheap: { input_tokens: (i + 1) * 1_000_000 } }, tools: {},
  })).join("\n"));
  if (events.length) write(join(root, ".agents/telemetry/delivery/events-test.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
  const vendored = join(root, ".claude/skills/mission-planner/scripts/vendor/js-yaml.mjs");
  mkdirSync(dirname(vendored), { recursive: true });
  cpSync(join(PACK, YAML), vendored);
  const log = (lines: Line[]): void =>
    write(join(tok, "worklog.jsonl"), lines.map((l) => JSON.stringify({ session_id: l.session, task: l.task, branch: l.branch ?? null, state: "done", at: "2026-01-01T00:00:00Z" })).join("\n"));
  log(worklog);

  const pack = () => {
    execFileSync("node", [join(PACK, "tokenomics/rollup.mjs"), "--project-dir", root, "--no-gh", "--quiet"]);
    return JSON.parse(readFileSync(join(tok, "runs.json"), "utf8"));
  };
  const ext = () => {
    const board = new BoardModel(oct);
    board.rebuild();
    return rollup({ repoRoot: root, artifactsRoot: oct, board, source: jsonlSource(join(tok, "raw/segments.jsonl")), prices: PRICES });
  };
  /** `{"alpha/M1": {"T1.1": 1, "-": 2}}`: cost per measured task, `-` for mission level. Both copies. */
  const credit = () => {
    const board = new BoardModel(oct);
    board.rebuild();
    const refs = new Map(board.listCampaigns().flatMap((c) => board.listMissions(c.id).map((m) => [m.id, `${c.folderPath.split("/").pop()}/${m.title.split(" ")[0]}`] as const)));
    type PackRow = { work_item_ref: string; _octobots: { tasks?: Array<{ id: string | null; unmeasured?: boolean; cost_api_equivalent_usd: number }> } };
    const p = Object.fromEntries((pack().runs as PackRow[]).map((r) => [r.work_item_ref,
      Object.fromEntries((r._octobots.tasks ?? []).filter((t) => !t.unmeasured).map((t) => [t.id ?? "-", t.cost_api_equivalent_usd]))]));
    const e = Object.fromEntries(ext().runs.map((r) => [refs.get(r.missionId ?? "") ?? r.missionTitle,
      Object.fromEntries(r.tasks.filter((t) => !t.unmeasured).map((t) => [t.taskId ?? "-", t.costUsd]))]));
    return { pack: p, ext: e };
  };
  return { log, pack, ext, credit };
}
const both = (x: unknown) => ({ pack: x, ext: x });

describe("a segment is credited only to a logged task of its own mission", () => {
  const seg: Seg = { session: "s", branch: "fix/alpha-m1-flaky" };

  it("uses the session's last logged task of the same mission, from another branch", () => {
    const p = project([seg], [
      { session: "s", task: "T1.1", branch: "feat/alpha-m1-t1" },
      { session: "s", task: "T1.2", branch: "feat/alpha-m1-t2" },
    ]);
    expect(p.credit()).toEqual(both({ "alpha/M1": { "T1.2": 1 } }));
  });

  it.each([
    ["another mission of the campaign", { session: "s", task: "T2.1", branch: "feat/alpha-m2-t1" }],
    ["the same mission number in another campaign", { session: "s", task: "T1.1", branch: "feat/beta-m1-t1" }],
    ["a label two campaigns share, logged on main", { session: "s", task: "T1.1", branch: "main" }],
    ["a label two campaigns share, logged with no branch", { session: "s", task: "T1.1" }],
    ["a label only another campaign has, logged on main", { session: "s", task: "T1.3", branch: "main" }],
    ["a different session", { session: "other", task: "T1.1", branch: "feat/alpha-m1-t1" }],
  ] as Array<[string, Line]>)("stays at mission level when the only line is %s", (_why, line) => {
    expect(project([seg], [line]).credit()).toEqual(both({ "alpha/M1": { "-": 1 } }));
  });

  it("keeps M6 and M6b apart", () => {
    const p = project([{ session: "s", branch: "fix/alpha-m6-x" }, { session: "s", branch: "fix/alpha-m6b-x" }], [
      { session: "s", task: "T6b.1", branch: "feat/alpha-m6b-t1" },
    ]);
    expect(p.credit()).toEqual(both({ "alpha/M6": { "-": 1 }, "alpha/M6b": { "T6b.1": 2 } }));
  });

  it("accepts a line logged on main when only this mission has that task", () => {
    const p = project([{ session: "s", branch: "fix/alpha-m2-x" }], [{ session: "s", task: "T2.2", branch: "main" }]);
    expect(p.credit()).toEqual(both({ "alpha/M2": { "T2.2": 1 } }));
  });

  it("does not credit another mission's task that was logged on the segment's own branch", () => {
    // A task logged for another mission, even on this segment's own branch, never moves its task rows.
    const p = project([{ session: "s", branch: "board/alpha-m2-cleanup" }], [{ session: "s", task: "T1.1", branch: "board/alpha-m2-cleanup" }]);
    expect(p.credit()).toEqual(both({ "alpha/M2": { "-": 1 } }));
  });

  it("prefers a line on the segment's own branch over a later one elsewhere in the mission", () => {
    const p = project([{ session: "s", branch: "feat/alpha-m1-a" }], [
      { session: "s", task: "T1.1", branch: "feat/alpha-m1-a" },
      { session: "s", task: "T1.2", branch: "feat/alpha-m1-b" },
    ]);
    expect(p.credit()).toEqual(both({ "alpha/M1": { "T1.1": 1 } }));
  });

  it("does not credit a task this mission lacks, even when it was logged on this mission's branch", () => {
    // Only beta's M1 has a T1.3, so the line belongs there; alpha/M1's other spend stays at mission level.
    const p = project([{ session: "s", branch: "feat/alpha-m1-x" }, { session: "s", branch: "feat/beta-m1-y" }], [
      { session: "s", task: "T1.3", branch: "feat/alpha-m1-x" },
    ]);
    expect(p.credit()).toEqual(both({ "alpha/M1": { "-": 1 }, "beta/M1": { "T1.3": 2 } }));
  });

  it("gives a line the same mission that step 4 gives its branch", () => {
    // `alpha-handoff` names only the campaign; step 4 places the segment on beta/M1, the only owner of T1.3.
    const p = project([{ session: "s", branch: "alpha-handoff" }, { session: "s", branch: "fix/alpha-m1-z" }], [
      { session: "s", task: "T1.3", branch: "alpha-handoff" },
    ]);
    expect(p.credit()).toEqual(both({ "beta/M1": { "T1.3": 1 }, "alpha/M1": { "-": 2 } }));
  });

  it("credits the only mission that has the task when the line's campaign has none", () => {
    const p = project([{ session: "s", branch: "fix/alpha-m2-x" }], [{ session: "s", task: "T2.1", branch: "feat/beta-m3-t1" }]);
    expect(p.credit()).toEqual(both({ "alpha/M2": { "T2.1": 1 } }));
  });

  it("prefers a logged task over the branch's -t<n>", () => {
    const p = project([{ session: "s", branch: "feat/alpha-m1-t2" }], [{ session: "s", task: "T1.1", branch: "feat/alpha-m1-a" }]);
    expect(p.credit()).toEqual(both({ "alpha/M1": { "T1.1": 1 } }));
  });

  it("takes the last of several lines on the segment's own branch, in file order", () => {
    const p = project([{ session: "s", branch: "feat/alpha-m1-a" }], [
      { session: "s", task: "T1.2", branch: "feat/alpha-m1-a" },
      { session: "s", task: "T1.1", branch: "feat/alpha-m1-a" },
    ]);
    expect(p.credit()).toEqual(both({ "alpha/M1": { "T1.1": 1 } }));
  });

  it("ignores labels that name no task", () => {
    const p = project([seg], [
      { session: "s", task: "T1.2", branch: "feat/alpha-m1-b" },
      { session: "s", task: "TASK-106", branch: "feat/alpha-m1-c" },
      { session: "s", task: "T1", branch: "feat/alpha-m1-d" },
      { session: "s", task: "T1.9", branch: "feat/alpha-m1-e" },
    ]);
    expect(p.credit()).toEqual(both({ "alpha/M1": { "T1.2": 1 } }));
  });

  it("falls back to the branch's own -t<n> when no line belongs to the mission", () => {
    const p = project([{ session: "s", branch: "feat/alpha-m1-t2" }], [{ session: "s", task: "T3.1", branch: "feat/beta-m3-t1" }]);
    expect(p.credit()).toEqual(both({ "alpha/M1": { "T1.2": 1 } }));
  });

  it("leaves a mission's rows byte-identical when the session later logs tasks elsewhere", () => {
    const first: Line[] = [{ session: "s", task: "T1.1", branch: "feat/alpha-m1-t1" }];
    const p = project([seg, { session: "s", branch: "feat/alpha-m1-t1" }, { session: "s", branch: "board/alpha-m1-close" }], first);
    const rows = () => JSON.stringify([p.pack().runs, p.ext().runs]);
    const before = rows();
    expect(p.credit()).toEqual(both({ "alpha/M1": { "T1.1": 6 } }));
    p.log([...first,
      { session: "s", task: "T2.2", branch: "feat/alpha-m2-t2" },
      { session: "s", task: "T1.2", branch: "feat/beta-m1-t2" },
      { session: "s", task: "T3.1", branch: "main" },
      { session: "s", task: "T2.2", branch: "board/alpha-m1-close" },
    ]);
    expect(rows()).toBe(before);
  });
});

describe("a delivery-ledger window is found for every plan id form", () => {
  const codex: Seg = { session: "c", branch: "main", source: "codex", at: "2026-01-02T12:00:00Z" };
  const window = (plan: string, level: string, ref: string): Event[] => [
    { plan, level, ref, event: "dispatched", at: "2026-01-02T00:00:00Z" },
    { plan, level, ref, event: "completed", at: "2026-01-03T00:00:00Z" },
  ];
  it.each([
    ["alpha/run-1", "mission", "M1", "alpha/M1"],
    ["alpha/m1-run-1", "mission", "M1", "alpha/M1"],
    ["alpha/m6b-run-2", "task", "T6b.1", "alpha/M6b"],
    ["alpha/m2", "task", "T2.1", "alpha/M2"],
    ["alpha/m1-m2", "task", "T2.1", "alpha/M2"],
    // The ref names no mission: the plan id does.
    ["alpha/m1-run-1", "task", "TASK-106", "alpha/M1"],
    // A ref that names a mission wins over the plan id.
    ["alpha/m1-run-1", "task", "T2.1", "alpha/M2"],
    ["alpha/M6b-run-1", "mission", "M6B", "alpha/M6b"],
  ])("%s (%s %s) places a Codex segment on %s", (plan, level, ref, target) => {
    expect(project([codex], [], window(plan, level, ref)).credit()).toEqual(both({ [target]: { "-": 1 } }));
  });
  it.each([
    ["alpha/run-1", "task", "TASK-106"],
    ["alpha/m1-m2", "task", "TASK-106"],
    ["alpha/m1-run-1", "campaign", "alpha"],
    ["gamma/m1-run-1", "mission", "M1"],
  ])("%s (%s %s) names no single known mission, so the segment stays unattributed", (plan, level, ref) => {
    expect(project([codex], [], window(plan, level, ref)).credit()).toEqual(both({}));
  });
  it("leaves a segment outside the window, or a Claude segment inside it, unattributed", () => {
    const p = project([{ ...codex, at: "2026-01-05T00:00:00Z" }, { ...codex, source: undefined }], [], window("alpha/m1-run-1", "mission", "M1"));
    expect(p.credit()).toEqual(both({}));
  });
  it("leaves a segment two windows contain unattributed", () => {
    const p = project([codex], [], [...window("alpha/m1-run-1", "mission", "M1"), ...window("alpha/m2", "mission", "M2")]);
    expect(p.credit()).toEqual(both({}));
  });
});
