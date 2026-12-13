/**
 * An acceptance criterion must survive every edit, whatever shape it was written in. Both entity
 * implementations rewrite the whole file from what they parsed, so a criterion the parser skips is
 * deleted by the next unrelated edit; and the list editor sends criteria back as one string, which
 * used to cut a criterion to its first line and drop its evidence.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadEntity, dumpEntity } from "../src/entity-schema.js";
import { parseChecklist, renderChecklist } from "../src/checklist.js";
import { createCampaign, createMission, setCriterion, updateBrief } from "../src/write.js";
import { BoardModel } from "../src/board-model.js";

const SCRIPTS = resolve(
  __dirname,
  "../../../apps/vscode-extension/resources/octobots-pack/skill/mission-planner/scripts",
);
const pack = (await import(pathToFileURL(join(SCRIPTS, "entity-io.mjs")).href)) as {
  loadEntity: (text: string) => Record<string, unknown>;
  dumpEntity: (kind: string, fields: Record<string, unknown>) => string;
  parseChecklist: (s: string) => unknown;
};

const IMPLS: Array<[string, (kind: "mission" | "task", yaml: string) => string]> = [
  ["app entity-schema.ts", (kind, yaml) => dumpEntity(kind, loadEntity(yaml))],
  ["pack entity-io.mjs", (kind, yaml) => pack.dumpEntity(kind, pack.loadEntity(yaml))],
];
const SPREAD = `{${[..."a b"].map((c, i) => `'${i}': '${c}'`).join(", ")}}`;

const SHAPES: Array<[string, string, Array<Record<string, unknown>>]> = [
  ["plain strings", "\n  - one\n  - 42", [{ text: "one", done: false }, { text: "42", done: false }]],
  ["a ticked plain string", "\n  - '[x] one'\n  - '- [ ] two'", [{ text: "one", done: true }, { text: "two", done: false }]],
  ["an unquoted colon, read as a map", "\n  - Given a: b", [{ text: "Given a: b", done: false }]],
  ["a map with its own tick", "\n  - criterion: one\n    done: true", [{ text: "criterion: one", done: true }]],
  ["text that is itself a map", "\n  - text:\n      Given a: b\n    done: true", [{ text: "Given a: b", done: true }]],
  ["a string spread into letters by an older write", `\n  - ${SPREAD}`, [{ text: "a b", done: false }]],
  ["one text instead of a list", " just this", [{ text: "just this", done: false }]],
  ["a block of bullets", " |\n  - [x] one\n  - two", [{ text: "one", done: true }, { text: "two", done: false }]],
  ["a map instead of a list", "\n  first: one\n  second: two", [{ text: "first: one", done: false }, { text: "second: two", done: false }]],
  ["nothing at all", "\n  -\n  - ''", []],
];

describe.each(IMPLS)("%s keeps every criterion", (_name, roundTrip) => {
  it.each(SHAPES)("%s", (_shape, yaml, want) => {
    const once = roundTrip("task", `name: T1.1 - X\nacceptance_criteria:${yaml}\n`);
    expect(loadEntity(once).acceptanceCriteria).toEqual(want);
    expect(roundTrip("task", once)).toBe(once);
  });

  it("writes back a document it cannot read, and reads a plain string as a link", () => {
    const once = roundTrip("mission", "name: M1 - X\ndocuments:\n  - docs/a.md\n  - label: no target\n  - target: docs/b.md\n");
    expect(loadEntity(once).documents.map((d) => d.target)).toEqual(["docs/a.md", "docs/b.md"]);
    expect(once).toContain("label: no target");
    expect(roundTrip("mission", once)).toBe(once);
  });
});

describe("the two implementations agree", () => {
  it.each(SHAPES)("%s", (_shape, yaml) => {
    const src = `name: T1.1 - X\nacceptance_criteria:${yaml}\n`;
    expect(pack.dumpEntity("task", pack.loadEntity(src))).toBe(dumpEntity("task", loadEntity(src)));
  });

  it.each([
    "- [ ] a\n  more\n\n  after a blank\n- [x] b",
    "  - [ ] indented\n-  [x]  loose\nprose between\n  not a continuation",
    "- [ ] a\n  \\- [ ] not an item",
    "",
  ])("on the checklist %j", (s) => {
    expect(pack.parseChecklist(s)).toEqual(parseChecklist(s));
  });
});

describe("the checklist string", () => {
  it.each(["one\ntwo", "one\n\ntwo", "one\n  indented\n- bullet", "one\n- [ ] box\n\\- [x] escaped", "one\n1. two"])(
    "carries %j unchanged",
    (text) => {
      const items = [{ text, done: true }, { text: "next", done: false }];
      expect(parseChecklist(renderChecklist(items))).toEqual(items);
    },
  );
});

describe("edits on disk", () => {
  let root: string;
  let file: string;
  let id: string;
  const BODY =
    "name: M1 - X\nstatus: draft\nacceptance_criteria:\n  - text: |-\n      first line\n      second line\n" +
    "    done: true\n    evidence: run 42\n  - text: other\n    done: false\n    waiver: agreed\n";
  const criteria = () => loadEntity(readFileSync(file, "utf8")).acceptanceCriteria;
  const sent = () => {
    const board = new BoardModel(root);
    board.rebuild();
    return board.getMission(id)!.acceptanceCriteria;
  };
  const save = (s: string) => updateBrief(root, "mission", id, { acceptanceCriteria: s });
  const FIRST = { text: "first line\nsecond line", done: true, evidence: "run 42" };
  const OTHER = { text: "other", done: false, waiver: "agreed" };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "criteria-loss-"));
    const c = createCampaign(root, { name: "C" });
    const m = createMission(root, c.id, { title: "M1 - X" });
    id = m.id;
    file = join(root, m.folderPath, "mission.yaml");
    writeFileSync(file, BODY);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("saving the list unchanged changes nothing", () => {
    save(sent());
    expect(criteria()).toEqual([FIRST, OTHER]);
  });

  it("adding one keeps the others whole", () => {
    save(`${sent()}\n- [ ] added`);
    expect(criteria()).toEqual([FIRST, OTHER, { text: "added", done: false }]);
  });

  it("ticking or rewording one keeps its annotations", () => {
    save(sent().replace("- [ ] other", "- [x] reworded"));
    expect(criteria()).toEqual([FIRST, { text: "reworded", done: true, waiver: "agreed" }]);
  });

  it("removing or reordering never moves an annotation to another criterion", () => {
    save("- [ ] other");
    expect(criteria()).toEqual([OTHER]);
    writeFileSync(file, BODY);
    save("- [ ] other\n- [x] first line\n  second line");
    expect(criteria()).toEqual([OTHER, FIRST]);
  });

  it("a plain string survives a tick on another criterion, from the app and from the pack script", () => {
    const src = "name: M1 - X\nstatus: draft\nacceptance_criteria:\n  - plain\n  - text: other\n    done: false\n";
    const want = [{ text: "plain", done: false }, { text: "other", done: true }];
    writeFileSync(file, src);
    setCriterion(root, "mission", id, 2, true);
    expect(criteria()).toEqual(want);
    const dir = join(root, "cli");
    mkdirSync(dir);
    writeFileSync(join(dir, "mission.yaml"), src);
    execFileSync("node", [join(SCRIPTS, "set-criterion.js"), dir, "check", "2"], { stdio: "pipe" });
    expect(loadEntity(readFileSync(join(dir, "mission.yaml"), "utf8")).acceptanceCriteria).toEqual(want);
  });
});
