import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { planReviewStatus, type PlanReviewCandidate } from "./plan-review.js";
import { parseManagedBlock, mapBoardStatus, boardLineEntityName, parseDocumentLinks, type EntityKind, type ManagedFields } from "./managed-block.js";
import { parseChecklist, renderChecklist } from "./checklist.js";
import { slugify, uniqueSlug } from "./slug.js";
import { type BugParent, type BugSeverity } from "./types.js";
import { dumpEntity, loadEntity, type EntityFields, type AcceptanceCriterion, type DocumentLink } from "./entity-schema.js";
import { BoardModel } from "./board-model.js";

/** Entity kinds that are YAML files. */
type YamlKind = "campaign" | "mission" | "task" | "bug";

/**
 * Parse a `- [ ] text` / `- [x] text` checklist string into structured criteria.
 *
 * THE single spelling of this rule, and public because `BoardModel` exposes
 * `acceptanceCriteria` as the RENDERED checklist string (see `renderCriteria`),
 * so every consumer that needs the items back — the write path below, and
 * `@octoshell/graph`'s board reader — has to parse it. A private second copy in
 * a consumer is how the two drift: it lands stricter or looser than this one,
 * and the two then disagree about the same file while both look correct.
 *
 * The tolerance is deliberate and load-bearing, not sloppiness. Only the YAML
 * branch of `board-model.ts`'s `readEntity` runs `renderCriteria` and produces
 * machine-perfect `- [x] text`; the legacy `.md` branch hands back
 * `parseManagedBlock`'s `## Acceptance Criteria` section body VERBATIM. There,
 * `  - [ ] indented` and `-  [x]  loose` are the AUTHORED form of a criterion,
 * and a parser that rejects them reports a task's criteria as absent rather
 * than as written.
 */
export function parseCriteriaString(s: string): AcceptanceCriterion[] {
  return parseChecklist(s).map((c) => ({ ...c }));
}

/**
 * `next` (criteria back from the checklist string, which holds only text and tick) with what the string
 * cannot hold taken from `old`: the item's other keys (evidence, a waiver) and its exact text. An item is
 * matched by its text; one whose text was edited, by its place in a list of the same length.
 */
function keepAnnotations(old: AcceptanceCriterion[], next: AcceptanceCriterion[]): AcceptanceCriterion[] {
  const asSent = old.map((c) => parseChecklist(renderChecklist([c]))[0]?.text);
  const free = new Set(old.keys());
  // Items still in their place first, so a reworded item cannot claim another one's annotations.
  const same = next.map((c, i) => (asSent[i] === c.text && free.delete(i) ? i : undefined));
  next.forEach((c, i) => {
    if (same[i] !== undefined) return;
    same[i] = [...free].find((k) => asSent[k] === c.text);
    if (same[i] !== undefined) free.delete(same[i]!);
  });
  return next.map((c, i) => {
    const at = same[i];
    if (at !== undefined) return { ...old[at]!, done: c.done };
    return old.length === next.length && free.has(i) ? { ...old[i]!, text: c.text, done: c.done } : c;
  });
}

/** Field inputs for writing an entity; acceptance criteria are given in the checklist string form. */
interface WriteFields {
  name: string;
  description?: string;
  acceptanceCriteria?: string;
  status?: string;
  role?: string;
  target?: string;
  severity?: string;
  stepsToReproduce?: string;
  expected?: string;
  actual?: string;
  rca?: string;
  environment?: string;
  documents?: DocumentLink[];
  tokenomics?: Record<string, string | number | boolean>;
  notes?: string;
}

function toEntityFields(f: WriteFields): EntityFields {
  return {
    name: f.name,
    description: f.description ?? "",
    acceptanceCriteria: parseCriteriaString(f.acceptanceCriteria ?? ""),
    documents: f.documents ?? [],
    status: f.status,
    role: f.role,
    target: f.target,
    severity: f.severity,
    stepsToReproduce: f.stepsToReproduce,
    expected: f.expected,
    actual: f.actual,
    rca: f.rca,
    environment: f.environment,
    tokenomics: f.tokenomics,
    notes: f.notes,
  };
}

/** Write a `<kind>.yaml` from field inputs. */
function writeEntityYaml(absFolder: string, kind: YamlKind, f: WriteFields): void {
  mkdirSync(absFolder, { recursive: true });
  writeFileSync(join(absFolder, `${kind}.yaml`), dumpEntity(kind, toEntityFields(f)), "utf8");
}

/** Relative folder path of an entity by id (via a rebuilt BoardModel), or null. */
function entityFolderPath(kind: YamlKind, id: string, board: BoardModel): string | null {
  if (kind === "campaign") return board.getCampaign(id)?.folderPath ?? null;
  if (kind === "mission") return board.getMission(id)?.folderPath ?? null;
  if (kind === "task") return board.getTask(id)?.folderPath ?? null;
  return board.getBug(id)?.folderPath ?? null;
}

/** The resolved status the BoardModel computed for an entity (used when migrating a legacy .md). */
function entityStatus(kind: YamlKind, id: string, board: BoardModel): string | undefined {
  if (kind === "campaign") return board.getCampaign(id)?.status;
  if (kind === "mission") return board.getMission(id)?.status;
  if (kind === "task") return board.getTask(id)?.status;
  return board.getBug(id)?.status;
}

/**
 * Read an entity's current fields — from `<kind>.yaml` (full fidelity) or, during migration, a
 * legacy `<kind>.md` (best-effort; role lives on the parent line and may be dropped). Returns null
 * if neither file exists.
 */
function loadCurrentFields(root: string, kind: YamlKind, folderPath: string, resolvedStatus: string | undefined): EntityFields | null {
  const yamlPath = join(root, folderPath, `${kind}.yaml`);
  if (existsSync(yamlPath)) return loadEntity(readFileSync(yamlPath, "utf8"));
  const mdPath = join(root, folderPath, `${kind}.md`);
  if (!existsSync(mdPath)) return null;
  const md = readFileSync(mdPath, "utf8");
  const mf = parseManagedBlock(md);
  return {
    name: mf.name,
    description: mf.description ?? "",
    acceptanceCriteria: parseCriteriaString(mf.acceptanceCriteria ?? ""),
    documents: parseDocumentLinks(md),
    status: resolvedStatus, // md keeps status on the parent line — use the model's resolved value
    target: mf.target,
    severity: mf.severity,
    stepsToReproduce: mf.stepsToReproduce,
    expected: mf.expected,
    actual: mf.actual,
    rca: mf.rca,
    environment: mf.environment,
    // The write that follows replaces the `.md` with a `.yaml`; without this the free-form prose
    // below the managed block (recorded decisions, sign-offs) is destroyed by the conversion.
    notes: parseNotes(md),
  };
}

/**
 * Read-modify-write an entity's `<kind>.yaml`. Reading tolerates a legacy `<kind>.md` (which the
 * write then migrates to YAML, trashing the `.md`). Returns false if the entity isn't found.
 */
function patchEntity(root: string, kind: YamlKind, id: string, mutate: (f: EntityFields, folderPath: string) => void | false): boolean {
  const board = new BoardModel(root);
  board.rebuild();
  const folderPath = entityFolderPath(kind, id, board);
  if (!folderPath) return false;
  const fields = loadCurrentFields(root, kind, folderPath, entityStatus(kind, id, board));
  if (!fields) return false;
  // `false` from the mutator means "nothing to write" (a refused or no-op change): the file is untouched.
  if (mutate(fields, folderPath) === false) return true;
  const abs = join(root, folderPath);
  mkdirSync(abs, { recursive: true });
  writeFileSync(join(abs, `${kind}.yaml`), dumpEntity(kind, fields), "utf8");
  // A legacy .md may linger; YAML wins on dual-read and the dedicated migration retires the .md.
  return true;
}

function siblingSlugs(dir: string): Set<string> {
  try {
    return new Set(
      readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name),
    );
  } catch {
    return new Set();
  }
}

function relFromRoot(root: string, abs: string): string {
  return abs.slice(root.length).replace(/^[/\\]+/, "");
}

export function createCampaign(
  root: string,
  input: { name: string; description?: string; acceptanceCriteria?: string; target?: string },
): { id: string; folderPath: string } {
  const slug = uniqueSlug(slugify(input.name), siblingSlugs(join(root, "campaigns")));
  const folderPath = `campaigns/${slug}`;
  writeEntityYaml(join(root, folderPath), "campaign", {
    name: input.name,
    description: input.description ?? "",
    acceptanceCriteria: input.acceptanceCriteria ?? "",
    status: "draft",
    target: input.target ?? "",
  });
  return { id: `folder:${folderPath}`, folderPath };
}

// `addBoardLine` lived here: it wrote a child's board line onto a PARENT's markdown, the
// pre-YAML projection. Children are folder-derived now — a parent never enumerates them — so the
// function had no callers and calling it would have reintroduced stale parent projections. Removed
// rather than left in the package's public API. `removeSectionLine` below is NOT dead: the delete
// paths still use it to clean a legacy parent `.md`.

function parentFolder(
  root: string,
  kind: "mission" | "task",
  parentId: string,
): { abs: string; parentMd: string; childrenDir: string } | null {
  const board = new BoardModel(root);
  board.rebuild();
  if (kind === "mission") {
    const c = board.getCampaign(parentId);
    if (!c) return null;
    return {
      abs: join(root, c.folderPath),
      parentMd: join(root, c.folderPath, "campaign.md"),
      childrenDir: join(root, c.folderPath, "missions"),
    };
  }
  if (kind === "task") {
    const m = board.getMission(parentId);
    if (!m) return null;
    return {
      abs: join(root, m.folderPath),
      parentMd: join(root, m.folderPath, "mission.md"),
      childrenDir: join(root, m.folderPath, "tasks"),
    };
  }
  return null;
}

export function createMission(
  root: string,
  campaignId: string,
  input: { title: string; description?: string; acceptanceCriteria?: string },
): { id: string; folderPath: string } {
  const p = parentFolder(root, "mission", campaignId);
  if (!p) throw new Error(`Campaign not found: ${campaignId}`);
  const slug = uniqueSlug(slugify(input.title), siblingSlugs(p.childrenDir));
  const folderPath = join(relFromRoot(root, p.childrenDir), slug);
  writeEntityYaml(join(p.childrenDir, slug), "mission", {
    name: input.title,
    description: input.description ?? "",
    acceptanceCriteria: input.acceptanceCriteria ?? "",
  });
  // No parent projection — the mission is folder-derived, discovered by scanning missions/.
  return { id: `folder:${folderPath}`, folderPath };
}

export function createTask(
  root: string,
  missionId: string,
  input: { name: string; description?: string; acceptanceCriteria?: string; role?: string },
): { id: string; folderPath: string } {
  const p = parentFolder(root, "task", missionId);
  if (!p) throw new Error(`Mission not found: ${missionId}`);
  const slug = uniqueSlug(slugify(input.name), siblingSlugs(p.childrenDir));
  const folderPath = join(relFromRoot(root, p.childrenDir), slug);
  writeEntityYaml(join(p.childrenDir, slug), "task", {
    name: input.name,
    description: input.description ?? "",
    acceptanceCriteria: input.acceptanceCriteria ?? "",
    role: input.role,
  });
  // No parent projection — the task is folder-derived; its role/status live in its own task.yaml.
  return { id: `folder:${folderPath}`, folderPath };
}

export function createBug(
  root: string,
  parent: BugParent,
  input: { title: string; severity?: BugSeverity; description?: string },
): { id: string; folderPath: string } {
  const board = new BoardModel(root);
  board.rebuild();
  const parentEntity =
    "campaignId" in parent
      ? board.getCampaign(parent.campaignId)
      : board.getMission(parent.missionId);
  if (!parentEntity) throw new Error("Bug parent not found");
  const bugsDir = join(root, parentEntity.folderPath, "bugs");
  const slug = uniqueSlug(slugify(input.title), siblingSlugs(bugsDir));
  const folderPath = join(parentEntity.folderPath, "bugs", slug);
  writeEntityYaml(join(bugsDir, slug), "bug", {
    name: input.title,
    description: input.description ?? "",
    severity: input.severity ?? "major",
  });
  // No parent projection — the bug is folder-derived; its severity/status live in its own bug.yaml.
  return { id: `folder:${folderPath}`, folderPath };
}

// ── briefPathFor ─────────────────────────────────────────────────────────────

// ── updateBrief ───────────────────────────────────────────────────────────────

/**
 * Merge a patch of ManagedFields into an entity's .md file, preserving the
 * agent-owned tail below the `<!-- Auto-generated by Octobots` boundary comment.
 * Returns true on success, false if the entity or file is not found.
 */
export function updateBrief(root: string, kind: EntityKind, id: string, patch: Partial<ManagedFields>): boolean {
  return patchEntity(root, kind, id, (f) => {
    if (patch.name !== undefined) f.name = patch.name;
    if (patch.description !== undefined) f.description = patch.description;
    if (patch.acceptanceCriteria !== undefined) f.acceptanceCriteria = keepAnnotations(f.acceptanceCriteria, parseCriteriaString(patch.acceptanceCriteria));
    if (patch.status !== undefined) f.status = patch.status;
    if (patch.target !== undefined) f.target = patch.target;
    if (patch.severity !== undefined) f.severity = patch.severity;
    if (patch.stepsToReproduce !== undefined) f.stepsToReproduce = patch.stepsToReproduce;
    if (patch.expected !== undefined) f.expected = patch.expected;
    if (patch.actual !== undefined) f.actual = patch.actual;
    if (patch.rca !== undefined) f.rca = patch.rca;
    if (patch.environment !== undefined) f.environment = patch.environment;
    // Blank clears the field — `dumpEntity` omits an empty `notes` rather than writing `notes: ''`.
    if (patch.notes !== undefined) f.notes = patch.notes;
  });
}

// ── criteria / documents ─────────────────────────────────────────────────────

export function addCriterion(root: string, kind: EntityKind, id: string, text: string): boolean {
  return patchEntity(root, kind, id, (f) => {
    f.acceptanceCriteria.push({ text, done: false });
  });
}

export function setCriterion(root: string, kind: EntityKind, id: string, index1: number, checked: boolean): boolean {
  let hit = false;
  const ok = patchEntity(root, kind, id, (f) => {
    const c = f.acceptanceCriteria[index1 - 1];
    if (c) {
      c.done = checked;
      hit = true;
    }
  });
  return ok && hit;
}

export function addDocument(root: string, kind: EntityKind, id: string, label: string, target: string): boolean {
  return patchEntity(root, kind, id, (f) => {
    if (!f.documents.some((d) => d.target === target)) f.documents.push({ label, target }); // idempotent on target
  });
}

export function removeDocument(root: string, kind: EntityKind, id: string, target: string): boolean {
  return patchEntity(root, kind, id, (f) => {
    f.documents = f.documents.filter((d) => d.target !== target);
  });
}

// ── trashFolder / delete helpers ─────────────────────────────────────────────

/**
 * Soft-delete a folder by moving it under `octobots/.trash/`.
 * `octobots` is the root of the `.octobots` tree (the `root` arg in all write functions).
 * Creates `.trash/` if absent, renames into `.trash/<name>` (with `-2`/`-3` suffix on collision).
 * Falls back to `rmSync` on error.
 *
 * Returns true if the folder was moved/removed, false if it did not exist or nothing was done.
 * Never throws to the caller — all errors are swallowed internally.
 *
 * Folder-trash is the authoritative signal for "entity removed": the delete functions
 * (deleteTask, deleteBug, deleteMission, deleteCampaign) return this value directly.
 *
 * Ported from `.claude/skills/mission-planner/scripts/delete-task.js:77-91`; the walk-up is replaced
 * by the explicit `octobots` root since the library already has it as a parameter.
 */
export function trashFolder(folder: string, octobots?: string): boolean {
  // When folder does not exist there is nothing to remove.
  if (!existsSync(folder)) return false;
  // When octobots root is not supplied, walk up to find the .octobots ancestor (compat with scripts).
  let r = octobots;
  if (!r) {
    let cur = folder;
    while (basename(cur) !== ".octobots" && dirname(cur) !== cur) cur = dirname(cur);
    if (basename(cur) === ".octobots") r = cur;
  }
  try {
    if (r) {
      const trash = join(r, ".trash");
      mkdirSync(trash, { recursive: true });
      let dest = join(trash, basename(folder));
      for (let n = 2; existsSync(dest); n++) dest = join(trash, `${basename(folder)}-${n}`);
      renameSync(folder, dest);
      return true;
    }
  } catch { /* fall through to rmSync */ }
  try {
    rmSync(folder, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove a single `## <section>` list line matching `entityName` (using
 * `boardLineEntityName(...).toLowerCase()` as the key, same as the read model).
 * Ported from `delete-bug.js:34-44` single-line filter logic.
 */
function removeSectionLine(
  briefPath: string,
  section: "## Missions" | "## Tasks" | "## Bugs",
  entityName: string,
): boolean {
  if (!existsSync(briefPath)) return false;
  const nameKey = boardLineEntityName(entityName).toLowerCase();
  const lines = readFileSync(briefPath, "utf8").split("\n");
  const start = lines.findIndex((l) => new RegExp(`^${section}\\s*$`).test(l.trim()));
  if (start < 0) return false;
  let removed = false;
  const kept = lines.filter((raw, i) => {
    if (removed || i <= start) return true;
    if (/^##\s+/.test(raw.trim())) return true; // next section
    const m = raw.match(/^[-*]\s+(.*)$/) ?? raw.match(/^(\d+[.)]\s+)(.*)$/);
    if (!m) return true;
    // For `## Missions` and `## Bugs`, body is m[1]; for numbered items m[2]. Normalise:
    const body = m.length === 3 ? (m[2] ?? "") : (m[1] ?? "");
    // Strip leading [key:value] markers (severity, role, status)
    let rest = body.trim();
    for (let n = 0; n < 4; n++) rest = rest.replace(/^\[(?:[a-z]+):[^\]]+\]\s*/i, "").trim();
    if (boardLineEntityName(rest).toLowerCase() === nameKey) { removed = true; return false; }
    return true;
  });
  if (!removed) return false;
  writeFileSync(briefPath, kept.join("\n"), "utf8");
  return true;
}

/**
 * Remove the task's top-level block (item + nested lines) from mission.md `## Tasks`.
 * Ported from `delete-task.js:34-56` block-scan logic.
 */
function removeTaskBlock(briefPath: string, entityName: string): boolean {
  if (!existsSync(briefPath)) return false;
  const nameKey = boardLineEntityName(entityName).toLowerCase();
  const lines = readFileSync(briefPath, "utf8").split("\n");
  const start = lines.findIndex((l) => /^##\s+Tasks\s*$/.test(l.trim()));
  if (start < 0) return false;

  let sectionEnd = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test((lines[i] ?? "").trim())) { sectionEnd = i; break; }
  }

  const isTop = (l: string) => /^(\d+[.)]|[-*])\s+/.test(l);
  const tops: number[] = [];
  for (let i = start + 1; i < sectionEnd; i++) {
    if (isTop(lines[i] ?? "")) tops.push(i);
  }

  for (let t = 0; t < tops.length; t++) {
    const bStart = tops[t] ?? 0;
    const bEnd = t + 1 < tops.length ? (tops[t + 1] ?? sectionEnd) : sectionEnd;
    const head = lines[bStart] ?? "";
    const mt = head.match(/^(\d+)[.)]\s+(.*)$/);
    const mb = head.match(/^[-*]\s+(.*)$/);
    let title = (mt ? (mt[2] ?? "") : mb ? (mb[1] ?? "") : "");
    // Strip leading [key:value] markers (role, status, etc.)
    for (let n = 0; n < 4; n++) title = title.replace(/^\[(?:[a-z]+):[^\]]+\]\s*/i, "").trim();
    const hasNested = lines.slice(bStart + 1, bEnd).some((l) => l.trim() !== "");
    if (!hasNested) {
      const sep = title.match(/\s+[—–]\s+|:\s+/);
      if (sep && sep.index !== undefined) title = title.slice(0, sep.index).trim();
    }
    if (boardLineEntityName(title).toLowerCase() === nameKey) {
      const kept = [...lines.slice(0, bStart), ...lines.slice(bEnd)];
      writeFileSync(briefPath, kept.join("\n"), "utf8");
      return true;
    }
  }
  return false;
}

// ── Public delete API ─────────────────────────────────────────────────────────

/**
 * Delete a task: remove its block from mission.md `## Tasks` AND trash its folder.
 *
 * The entity FOLDER is authoritative for existence (BoardModel derives entities from disk).
 * Returns true iff the task was found AND its folder was successfully trashed/removed.
 * The board-line removal is best-effort cleanup and does not affect the return value.
 */
export function deleteTask(root: string, id: string): boolean {
  const board = new BoardModel(root);
  board.rebuild();
  const task = board.getTask(id);
  if (!task) return false;
  const mission = board.getMission(task.missionId);
  if (!mission) return false;
  const missionMd = join(root, mission.folderPath, "mission.md");
  // Best-effort: remove the board line; outcome does not affect the delete result.
  removeTaskBlock(missionMd, task.name);
  // Authoritative: folder-trash determines the return value.
  return trashFolder(join(root, task.folderPath), root);
}

/**
 * Delete a bug: remove its `## Bugs` line from the parent brief AND trash its folder.
 *
 * The entity FOLDER is authoritative for existence (BoardModel derives entities from disk).
 * Returns true iff the bug was found AND its folder was successfully trashed/removed.
 * The board-line removal is best-effort cleanup and does not affect the return value.
 */
export function deleteBug(root: string, id: string): boolean {
  const board = new BoardModel(root);
  board.rebuild();
  const bug = board.getBug(id);
  if (!bug) return false;
  // Resolve parent folder and brief path
  const parentFolderPath = bug.missionId
    ? board.getMission(bug.missionId)?.folderPath
    : board.getCampaign(bug.campaignId ?? "")?.folderPath;
  if (!parentFolderPath) return false;
  const parentMd = join(root, parentFolderPath, bug.missionId ? "mission.md" : "campaign.md");
  // Best-effort: remove the board line; outcome does not affect the delete result.
  removeSectionLine(parentMd, "## Bugs", bug.title);
  // Authoritative: folder-trash determines the return value.
  return trashFolder(join(root, bug.folderPath), root);
}

/**
 * Delete a mission: remove its `## Missions` line from campaign.md AND trash its folder.
 *
 * The entity FOLDER is authoritative for existence (BoardModel derives entities from disk).
 * Returns true iff the mission was found AND its folder was successfully trashed/removed.
 * The board-line removal is best-effort cleanup and does not affect the return value.
 */
export function deleteMission(root: string, id: string): boolean {
  const board = new BoardModel(root);
  board.rebuild();
  const mission = board.getMission(id);
  if (!mission) return false;
  const campaign = board.getCampaign(mission.campaignId);
  if (!campaign) return false;
  const campaignMd = join(root, campaign.folderPath, "campaign.md");
  // Best-effort: remove the board line; outcome does not affect the delete result.
  removeSectionLine(campaignMd, "## Missions", mission.title);
  // Authoritative: folder-trash determines the return value.
  return trashFolder(join(root, mission.folderPath), root);
}

/**
 * Delete a campaign: trash its folder (campaigns have no parent board line).
 *
 * The entity FOLDER is authoritative for existence (BoardModel derives entities from disk).
 * Returns true iff the campaign was found AND its folder was successfully trashed/removed.
 */
export function deleteCampaign(root: string, id: string): boolean {
  const board = new BoardModel(root);
  board.rebuild();
  const campaign = board.getCampaign(id);
  if (!campaign) return false;
  // Authoritative: folder-trash determines the return value.
  return trashFolder(join(root, campaign.folderPath), root);
}

// ── setStatus ────────────────────────────────────────────────────────────────

/**
 * Set the status of an entity on the board. Status lives in the entity's own YAML — no parent
 * projection. Returns true on success, false when the entity isn't found or the state is unknown.
 */
export function setStatus(root: string, kind: EntityKind, id: string, state: string): boolean {
  const mapped = mapBoardStatus(state);
  if (!mapped) return false;
  // Status lives in the entity's OWN yaml — no parent projection to keep in sync.
  return patchEntity(root, kind, id, (f) => {
    f.status = mapped;
  });
}

/** Outcome of {@link setStatusChecked}. `not-found` covers an unknown entity and an unknown state. */
export type SetStatusResult =
  | { ok: true }
  | { ok: false; reason: "not-found" }
  | { ok: false; reason: "plan-review-missing"; message: string };

/**
 * `setStatus` plus the plan-review rule (mission M5 AC2; the pack's set-status.js is the other
 * implementation). Only a MISSION moving into `executing` from a different stored status is checked:
 * it needs a plan review in its own or its campaign's notes (`planReviewStatus`). Without one the
 * file is left byte-identical and `plan-review-missing` comes back with a message naming what is
 * missing and how to record a review. `opts.force` (a reason) overrides: the mission notes get
 * `## Plan review overridden (<YYYY-MM-DD UTC>)` + the reason appended, as set-status.js writes it.
 * A legacy record is allowed silently; the warning is script output only (campaign decision 12).
 * Every other kind and every other move behaves as `setStatus`.
 */
export function setStatusChecked(
  root: string,
  kind: EntityKind,
  id: string,
  state: string,
  opts: { force?: string; now?: () => Date } = {},
): SetStatusResult {
  const mapped = mapBoardStatus(state);
  if (!mapped) return { ok: false, reason: "not-found" };
  let refusal: SetStatusResult | null = null;
  const found = patchEntity(root, kind, id, (f, folderPath) => {
    // The before-state as the board shows it: `Done` / `awaiting approval` are the canonical values.
    const from = mapBoardStatus(f.status ?? "") ?? "draft";
    if (kind === "mission" && mapped === "executing" && from !== "executing") {
      const { notes: campaignNotes, error } = campaignNotesOf(root, folderPath);
      const review = planReviewStatus(f.notes, campaignNotes);
      if (!review.ok) {
        const reason = normaliseForceReason(opts.force);
        if (reason === null) {
          refusal = { ok: false, reason: "plan-review-missing", message: planReviewRefusal(f.name, review.candidates, error) };
          return false;
        }
        const day = (opts.now?.() ?? new Date()).toISOString().slice(0, 10);
        const note = `## Plan review overridden (${day})\n${reason}`;
        const old = f.notes ?? "";
        f.notes = old ? `${old}${old.endsWith("\n") ? "\n" : "\n\n"}${note}` : note;
      }
    }
    f.status = mapped;
  });
  if (refusal) return refusal;
  return found ? { ok: true } : { ok: false, reason: "not-found" };
}

/**
 * A `--force` reason as set-status.js records it: whitespace collapsed and trimmed, and a leading `#`
 * escaped (`\#`) so the override note can never forge a `## Plan review (...)` heading. `null` when
 * there is no reason (no override asked for).
 */
function normaliseForceReason(force: string | undefined): string | null {
  if (force === undefined) return null;
  const reason = force.replace(/\s+/g, " ").trim();
  if (!reason) return null;
  return reason.startsWith("#") ? `\\${reason}` : reason;
}

/**
 * The notes of the campaign holding mission `missionId` (`<mission dir>/../../campaign.yaml`, as the
 * script reads it). An unreadable campaign file is empty notes plus the error, never a throw.
 */
function campaignNotesOf(root: string, missionFolderPath: string): { notes: string; error: string | null } {
  const campaignFolder = join(missionFolderPath, "..", "..");
  try {
    return { notes: loadCurrentFields(root, "campaign", campaignFolder, undefined)?.notes ?? "", error: null };
  } catch (e) {
    return { notes: "", error: `${join(campaignFolder, "campaign.yaml")}: ${String((e as Error).message).split("\n")[0]}` };
  }
}

/** Why a move into executing is refused, and how to record a review or override. (set-status.js prints the same.) */
function planReviewRefusal(title: string, candidates: PlanReviewCandidate[], campaignError: string | null): string {
  // Same wording and record template as set-status.js's refuse() (pack skill/mission-planner/scripts).
  const reason = candidates.length === 0 ? "no plan review is recorded" : "a plan review is recorded but does not approve the start";
  const lines = [`Cannot move "${title}" into executing: ${reason}.`];
  if (campaignError) lines.push(`The campaign notes could not be read (${campaignError}).`);
  if (candidates.length === 0) {
    lines.push("There is no `## Plan review (...)` heading in the mission notes or the campaign notes.");
  } else {
    for (const c of candidates) lines.push(`${c.where} notes: "${c.heading}": ${c.missing.join("; ")}`);
  }
  lines.push(
    "To record a review, write the record below into the mission notes or the campaign notes with entity-io.mjs",
    "(loadEntity/dumpEntity; see mission-planner SKILL.md, Plan review), never by editing the YAML text.",
    "Fill the placeholders and keep one verdict. The lines between the markers start in column 0:",
    "--- record template (paste into the mission or campaign notes) ---",
    "## Plan review (<names or roles>, <date>)",
    "Reviewers: ba (<name>), tech-lead (<name>)",
    "Verdict: approved | approved with nits",
    "--- end of record template ---",
  );
  return lines.join("\n");
}

// ── md → yaml entity migration ────────────────────────────────────────────────

/** The status / role / severity a child carries on its parent's `## Tasks`/`## Bugs`/`## Missions` line. */
interface ParentMarker {
  status?: string;
  role?: string;
  severity?: string;
}

/**
 * Parse the `[key:value]` markers off the board lines under a `## Tasks`/`## Bugs`/`## Missions`
 * section of a parent `.md`, keyed by the child's board-line entity name (lowercased). Prefers the
 * agent-owned tail after the `<!-- Auto-generated by Octobots` boundary comment; falls back to the
 * whole text. Used only by the md→yaml migration to fold a child's status/role/severity into the
 * child's own file (mirrors `board-model.ts` `parseSectionBoardStatuses`, extended to role/severity).
 */
function parseParentMarkers(text: string, section: "## Tasks" | "## Bugs" | "## Missions"): Map<string, ParentMarker> {
  const out = new Map<string, ParentMarker>();
  if (!text) return out;
  const boundaryIdx = text.indexOf("<!-- Auto-generated by Octobots");
  const scan = boundaryIdx >= 0 ? text.slice(boundaryIdx) : text;
  const head = new RegExp(`^${section}\\s*$`, "m").exec(scan);
  if (!head) return out;
  const after = scan.slice(head.index + head[0].length);
  // The section runs until the next SIBLING board heading (## Tasks/## Bugs/## Missions), NOT the next
  // heading of any kind — a `## Tokenomics` (or any other) block appended between the heading and the
  // board lines must not truncate the scan and orphan the `[status:]` markers below it. Bullet-line
  // matching keys each marker by entity name, so scanning past a content section is safe.
  const nextHeading = after.search(/^##\s+(?:Tasks|Bugs|Missions)\s*$/m);
  const body = nextHeading >= 0 ? after.slice(0, nextHeading) : after;
  for (const line of body.split("\n")) {
    const bullet = line.match(/^[-*]\s+(.*)$/) ?? line.match(/^\d+[.)]\s+(.*)/);
    if (!bullet) continue;
    let rest = bullet[1] ?? "";
    const marker: ParentMarker = {};
    for (;;) {
      const m = rest.match(/^\[([a-z]+):([^\]]*)\]\s*/i);
      if (!m) break;
      const key = (m[1] ?? "").toLowerCase();
      const val = (m[2] ?? "").trim();
      if (key === "status") marker.status = mapBoardStatus(val) ?? undefined;
      else if (key === "role") marker.role = val || undefined;
      else if (key === "severity") marker.severity = val || undefined;
      rest = rest.slice(m[0].length);
    }
    const nameKey = boardLineEntityName(rest).toLowerCase();
    if (!nameKey) continue;
    out.set(nameKey, marker);
  }
  return out;
}

/**
 * Fold a legacy `## Tokenomics` markdown block (`key: value` lines) into the open `tokenomics` map.
 * Numeric values coerce to numbers and `true`/`false` to booleans; everything else stays a string,
 * so `estimate_basis`/`note`/`maturity` survive. Returns undefined when there is no block.
 */
function parseTokenomicsBlock(md: string): Record<string, string | number | boolean> | undefined {
  const block = /^##[ \t]+Tokenomics[ \t]*\n([\s\S]*?)(?=\n##\s|\n<!--|$(?![\s\S]))/m.exec(md)?.[1];
  if (block === undefined) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const line of block.split("\n")) {
    const m = /^\s*[-*]?\s*([a-z_]+)\s*:\s*(.+?)\s*$/i.exec(line);
    if (!m || !m[1] || m[2] === undefined) continue;
    const raw = m[2].trim();
    let val: string | number | boolean = raw;
    if (/^-?\d+(\.\d+)?$/.test(raw)) val = Number(raw);
    else if (raw === "true" || raw === "false") val = raw === "true";
    out[m[1].toLowerCase()] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Capture free-form appended prose the migration would otherwise silently drop. Below the
 * managed-block boundary an agent may record decisions, rationale, or product sign-offs under their
 * own `##` headings (`## Decision`, `## Update`, `## Product decisions`, …). Everything below the
 * boundary that is NOT a recognised structural section — the board-line projections
 * (`## Tasks`/`## Bugs`/`## Missions`), the folded `## Tokenomics`, or a placeholder-only stub — is
 * preserved verbatim into the entity's `notes` field. Returns undefined when nothing meaningful is left.
 */
function parseNotes(md: string): string | undefined {
  const marker = md.indexOf("Auto-generated by Octobots");
  if (marker < 0) return undefined;
  const close = md.indexOf("-->", marker);
  if (close < 0) return undefined;
  const tail = md.slice(close + 3);
  // Structural sections are handled elsewhere — never fold them into notes.
  const STRUCTURAL = /^(Tasks|Bugs|Missions|Tokenomics|Sessions|Runs)\b/i;
  const kept: string[] = [];
  // Split the agent-owned tail into `## `-headed parts (any leading chunk before the first heading
  // is kept too). Drop structural and placeholder-only sections; keep the rest verbatim.
  for (const part of tail.split(/(?=^##[ \t]+)/m)) {
    const heading = /^##[ \t]+(.+?)[ \t]*$/m.exec(part);
    if (heading && STRUCTURAL.test(heading[1] ?? "")) continue;
    // Placeholder-only content (`_(none)_`, `_(no sub-tasks — atomic task)_`, bare whitespace) carries nothing.
    const stripped = part.replace(/^##[ \t]+.*$/m, "").replace(/_\([^)]*\)_/g, "").trim();
    if (!stripped) continue;
    kept.push(part.trim());
  }
  const notes = kept.join("\n\n").trim();
  return notes || undefined;
}

/**
 * Migrate one entity folder from `<kind>.md` to `<kind>.yaml`, folding a parent board-line marker
 * (status/role/severity) and — for missions/tasks — a `## Tokenomics` block into the child's own
 * fields. Skips a folder that has no `.md` or already has a `.yaml` (never overwrites). After writing
 * the yaml it re-reads it, then trashes the source `.md` (soft-delete, never a hard delete). Returns
 * true iff a `.md` was migrated.
 */
function migrateOneEntity(
  root: string,
  folder: string,
  kind: YamlKind,
  markers: Map<string, ParentMarker> | null,
): boolean {
  const mdPath = join(folder, `${kind}.md`);
  const yamlPath = join(folder, `${kind}.yaml`);
  if (!existsSync(mdPath) || existsSync(yamlPath)) return false; // only migrate md-without-yaml (idempotent)

  const md = readFileSync(mdPath, "utf8");
  const mf = parseManagedBlock(md);
  const marker = markers?.get(boardLineEntityName(mf.name).toLowerCase());
  const campaignStatus = mf.status ? mapBoardStatus(mf.status) ?? mf.status : undefined;

  const fields: WriteFields = {
    name: mf.name,
    description: mf.description,
    acceptanceCriteria: mf.acceptanceCriteria,
    documents: parseDocumentLinks(md),
    // Campaign carries its own `## Status`; every other kind takes its status from the parent line.
    status: kind === "campaign" ? campaignStatus : marker?.status,
    role: marker?.role,
    target: mf.target,
    // Severity lives in the bug's own `## Severity`; a parent `[severity:]` marker is the fallback.
    severity: kind === "bug" ? mf.severity || marker?.severity : undefined,
    stepsToReproduce: mf.stepsToReproduce,
    expected: mf.expected,
    actual: mf.actual,
    rca: mf.rca,
    environment: mf.environment,
    tokenomics: kind === "mission" || kind === "task" ? parseTokenomicsBlock(md) : undefined,
    // Preserve any free-form appended prose (recorded decisions/rationale/sign-offs) verbatim.
    notes: parseNotes(md),
  };

  writeFileSync(yamlPath, dumpEntity(kind, toEntityFields(fields)), "utf8");
  // Reversible-ish: re-read the yaml we just wrote before trashing the source — bail on a bad read.
  try {
    loadEntity(readFileSync(yamlPath, "utf8"));
  } catch {
    return false;
  }
  trashFolder(mdPath, root); // trash-not-delete the legacy `.md`
  return true;
}

/**
 * One-time, idempotent migration of every entity file from Markdown to YAML. For each entity folder
 * that still has a legacy `<kind>.md` and no `<kind>.yaml`, parse the `.md`, fold the parent's
 * `[status:]`/`[role:]`/`[severity:]` board-line markers and a `## Tokenomics` block into the CHILD's
 * yaml, write `<kind>.yaml`, then trash the `.md`. A folder already on yaml is skipped and an existing
 * yaml is never overwritten. Dual-read keeps a half-migrated board working mid-sweep. Returns how many
 * `.md` entity files were migrated.
 */
export function migrateEntitiesToYaml(root: string): number {
  const dirs = (p: string): string[] => {
    try {
      return readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
  };
  const readIf = (p: string): string => (existsSync(p) ? readFileSync(p, "utf8") : "");

  let migrated = 0;
  const bump = (ok: boolean): void => {
    if (ok) migrated++;
  };

  const campaignsDir = join(root, "campaigns");
  for (const cslug of dirs(campaignsDir)) {
    const cFolder = join(campaignsDir, cslug);
    // Read the parent .md up front — the children fold its board-line markers before it is trashed.
    const cMd = readIf(join(cFolder, "campaign.md"));
    const cBugMarkers = parseParentMarkers(cMd, "## Bugs");
    const cMissionMarkers = parseParentMarkers(cMd, "## Missions");

    // Campaign-level bugs.
    for (const bslug of dirs(join(cFolder, "bugs"))) {
      bump(migrateOneEntity(root, join(cFolder, "bugs", bslug), "bug", cBugMarkers));
    }

    // Missions and their children.
    for (const mslug of dirs(join(cFolder, "missions"))) {
      const mFolder = join(cFolder, "missions", mslug);
      const mMd = readIf(join(mFolder, "mission.md"));
      const mBugMarkers = parseParentMarkers(mMd, "## Bugs");
      const mTaskMarkers = parseParentMarkers(mMd, "## Tasks");
      for (const bslug of dirs(join(mFolder, "bugs"))) {
        bump(migrateOneEntity(root, join(mFolder, "bugs", bslug), "bug", mBugMarkers));
      }
      for (const tslug of dirs(join(mFolder, "tasks"))) {
        bump(migrateOneEntity(root, join(mFolder, "tasks", tslug), "task", mTaskMarkers));
      }
      // The mission itself takes its status from the campaign's `## Missions` marker.
      bump(migrateOneEntity(root, mFolder, "mission", cMissionMarkers));
    }

    // The campaign itself carries its own `## Status`; no parent markers.
    bump(migrateOneEntity(root, cFolder, "campaign", null));
  }
  return migrated;
}
