// Shared entity YAML I/O for the standalone pack scripts. Mirrors packages/board/src/entity-schema.ts
// (the on-disk shape BoardModel reads) so the scripts and the app agree byte-for-byte: snake_case
// keys, `acceptance_criteria` as a list of {text,done}, `documents` as a list of {label,target},
// and status/role/severity/tokenomics living in the child's OWN file. Zero external install — it
// imports only the vendored js-yaml bundle. Keep this in step with entity-schema.ts.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { load as yamlLoad, dump as yamlDump, FAILSAFE_SCHEMA } from "./vendor/js-yaml.mjs";

/** The four YAML entity kinds (workflow is a `.js` script, not an entity file). */
export const ENTITY_KINDS = ["campaign", "mission", "task", "bug"];

// ── slug helpers ───────────────────────────────────────────────────────────────
export const newId = () => randomUUID().replace(/-/g, "").slice(0, 12);
export function slugify(s) {
  const out = String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/g, "");
  return out || newId().slice(0, 8);
}
export function siblingSlugs(dir) {
  return existsSync(dir)
    ? new Set(readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name))
    : new Set();
}
export function uniqueSlug(base, taken) {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

// ── canonical status mapping (mirrors managed-block.ts mapBoardStatus) ──────────
export function mapBoardStatus(raw) {
  const key = String(raw ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
  switch (key) {
    case "draft": return "draft";
    case "active": case "executing": case "in progress": case "running": return "executing";
    case "awaiting approval": case "awaitingapproval": case "awaiting": return "awaitingApproval";
    case "done": case "complete": case "completed": return "done";
    case "failed": case "fail": return "failed";
    case "cancelled": case "canceled": return "cancelled";
    default: return null;
  }
}

// ── parse / serialize (mirrors entity-schema.ts loadEntity/dumpEntity) ──────────
function asString(v) { return typeof v === "string" ? v : v == null ? "" : String(v); }
function optString(v) { return typeof v === "string" && v.length ? v : undefined; }
/** The top-level keys this schema owns; anything else round-trips through `extra`. */
export const KNOWN_KEYS = [
  "name",
  "description",
  "acceptance_criteria",
  "documents",
  "status",
  "role",
  "target",
  "severity",
  "steps_to_reproduce",
  "expected",
  "actual",
  "rca",
  "environment",
  "tokenomics",
  "notes",
];

/** Which top-level keys each kind emits. A known key outside its kind's list is misplaced. */
export const KIND_KEYS = {
  campaign: ["name", "status", "target", "description", "acceptance_criteria", "documents", "tokenomics", "notes"],
  mission: ["name", "status", "description", "acceptance_criteria", "documents", "tokenomics", "notes"],
  task: ["name", "status", "role", "description", "acceptance_criteria", "tokenomics", "notes"],
  bug: ["name", "status", "severity", "description", "steps_to_reproduce", "expected", "actual", "rca", "environment", "notes"],
};

/** The item's keys minus the ones named — carried through so nothing on the item is dropped. */
function restOf(item, owned) {
  const rest = {};
  for (const [k, v] of Object.entries(item)) {
    if (!owned.includes(k)) rest[k] = v;
  }
  return rest;
}

/** True for a value that carries nothing — absent, blank, or an empty list/map. */
function isEmptyish(v) {
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v).length === 0;
  return false;
}

/**
 * Everything worth carrying across a round-trip: keys the schema does not know, plus keys it DOES
 * know that carry content. `dumpEntity` only re-emits what the kind did not already write, so a
 * known key lands here purely as a safety net for the kinds that do not own it (a `documents:` on a
 * task, say) — malformed, but never silently deleted. Empty values are skipped so a round-trip does
 * not litter every file with `documents: []`.
 */
function carryForward(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!KNOWN_KEYS.includes(k) || !isEmptyish(v)) out[k] = v;
  }
  return out;
}
/** A plain YAML map, as opposed to a list, a date or a scalar. */
function isMap(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
}
/** A value as one line of readable text: `key: value` pairs for a map, so nothing in it is lost. */
function describeValue(v) {
  if (v === null || typeof v !== "object" || v instanceof Date) return asString(v);
  if (Array.isArray(v)) return JSON.stringify(v);
  return Object.entries(v)
    .map(([k, x]) => `${k}: ${x !== null && typeof x === "object" ? JSON.stringify(x) : asString(x)}`.trim())
    .join("; ");
}

/**
 * One criterion from whatever was written, or null when there is nothing in it. The shape is
 * `{ text, done }`, but people and agents also write a plain string (`- [x] done` ticks included) or an
 * unquoted `Given a: b`, which YAML reads as a map. Dropping those deleted them at the next write.
 * `src` is the same item with its scalars as typed (`1.10`, `null`), for turning into text.
 */
function parseCriterion(item, src = item) {
  if (isMap(item)) {
    const from = isMap(src) ? src : item;
    const done = Boolean(item.done);
    if ("text" in item) {
      return { text: item.text == null ? "" : describeValue(from.text), done, ...restOf(item, ["text", "done"]) };
    }
    const keys = Object.keys(item);
    const values = Object.values(item);
    // A string an older dump spread into { 0: "a", 1: "b", ... }.
    if (keys.length && keys.every((k, i) => k === String(i)) && values.every((v) => typeof v === "string" && v.length === 1)) {
      return parseCriterion(values.join(""));
    }
    // `AC1: { text, done }`: a criterion under its own label.
    const [label = ""] = keys;
    const inner = item[label];
    if (keys.length === 1 && isMap(inner) && "text" in inner) {
      const c = parseCriterion(inner, from[label]);
      return { ...c, text: `${label}: ${c.text}` };
    }
    const text = describeValue(restOf(from, ["done"]));
    return text ? { text, done } : null;
  }
  const s = describeValue(src).trim();
  const box = /^(?:[-*]\s+)?\[([ xX])\]\s*([\s\S]*)$/.exec(s);
  const text = box ? box[2] : s;
  return text ? { text, done: box ? box[1] !== " " : false } : null;
}

/** A text block as items: each bullet or checkbox line starts one, and any other line continues the one above. */
function blockItems(s) {
  const out = [];
  for (const line of s.split(/\r?\n/)) {
    if (!out.length || /^\s*(?:[-*]\s+|\[[ xX]\])/.test(line)) out.push(line.replace(/^\s*[-*]\s+/, ""));
    else out[out.length - 1] += `\n${line.trimEnd()}`;
  }
  return out;
}

/** The `acceptance_criteria` value as criteria: a list, or a text block, one scalar or a map in its place. */
function parseCriteria(v, src = v) {
  let pairs = [];
  if (Array.isArray(v)) pairs = v.map((item, i) => [item, Array.isArray(src) ? src[i] : item]);
  else if (typeof v === "string") pairs = blockItems(v).map((item) => [item, item]);
  else if (isMap(v) && !("text" in v)) {
    pairs = Object.entries(v).map(([k, x]) => [{ [k]: x }, { [k]: isMap(src) ? src[k] : x }]);
  } else if (v != null) pairs = [[v, src]];
  return pairs.map(([item, from]) => parseCriterion(item, from)).filter((c) => c !== null);
}

/** `parseCriteria` for a file, reading it a second time for the typed text only when an item is not `{ text: string }`. */
function readCriteria(v, yaml) {
  if (v == null || (Array.isArray(v) && v.every((item) => isMap(item) && typeof item.text === "string"))) return parseCriteria(v);
  let src = v;
  try {
    src = yamlLoad(yaml, { schema: FAILSAFE_SCHEMA }).acceptance_criteria;
  } catch {
    // A tag that schema does not know: the typed values are the best text there is.
  }
  return parseCriteria(v, src);
}
/** A `documents` item the board can read: a map with a target, or the target alone as a plain string. */
function parseDocument(item) {
  if (typeof item === "string" && item.trim()) return { label: item.trim(), target: item.trim() };
  if (!item || typeof item !== "object" || !("target" in item)) return null;
  // A target or label that is itself a map or list has no text form; left unread, it is written back as it was.
  if ([item.target, item.label].some((x) => x !== null && typeof x === "object")) return null;
  const target = asString(item.target);
  if (!target) return null;
  return { label: asString(item.label) || target, target, ...restOf(item, ["label", "target"]) };
}
function parseDocuments(v) {
  return Array.isArray(v) ? v.map(parseDocument).filter((d) => d !== null) : [];
}
/** What `parseDocuments` could not read, so `dumpEntity` can write it back instead of deleting it. */
function unreadDocuments(v) {
  if (Array.isArray(v)) return v.filter((item) => !isEmptyish(item) && !parseDocument(item));
  return isEmptyish(v) ? [] : [v];
}
function parseTokenomics(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  // Every value is kept, scalar or not — dropping a nested block would silently lose an estimate's
  // breakdown on the next unrelated write.
  const out = { ...v };
  return Object.keys(out).length ? out : undefined;
}

/** Parse a `<kind>.yaml` body into camelCase fields (missing keys default rather than throw). */
export function loadEntity(text) {
  const raw = yamlLoad(text) ?? {};
  return {
    name: asString(raw.name),
    description: asString(raw.description),
    acceptanceCriteria: readCriteria(raw.acceptance_criteria, text),
    documents: parseDocuments(raw.documents),
    status: optString(raw.status),
    role: optString(raw.role),
    target: optString(raw.target),
    severity: optString(raw.severity),
    stepsToReproduce: optString(raw.steps_to_reproduce),
    expected: optString(raw.expected),
    actual: optString(raw.actual),
    rca: optString(raw.rca),
    environment: optString(raw.environment),
    tokenomics: parseTokenomics(raw.tokenomics),
    notes: optString(raw.notes),
    extra: carryForward(raw),
  };
}

/** Serialize fields to a `<kind>.yaml` body, emitting only the keys that kind uses, in a stable order. */
export function dumpEntity(kind, f) {
  const o = { name: f.name };
  o.status = f.status ?? "draft";
  if (kind === "campaign") o.target = f.target ?? "";
  if (kind === "task" && f.role) o.role = f.role;
  if (kind === "bug") o.severity = f.severity ?? "major";
  o.description = f.description ?? "";
  if (kind === "bug") {
    o.steps_to_reproduce = f.stepsToReproduce ?? "";
    o.expected = f.expected ?? "";
    o.actual = f.actual ?? "";
    o.rca = f.rca ?? "";
    o.environment = f.environment ?? "";
  } else {
    // Spread the item's other keys back out — an agent may annotate a criterion (evidence, who
    // verified it) and a rewrite must not strip that. `parseCriteria` again, because a caller may have
    // pushed a bare string: spreading one wrote it out letter by letter.
    o.acceptance_criteria = parseCriteria(f.acceptanceCriteria).map((c) => ({
      text: c.text,
      done: c.done,
      ...restOf(c, ["text", "done"]),
    }));
  }
  if (kind === "campaign" || kind === "mission") {
    o.documents = [
      ...(f.documents ?? []).map((d) => ({ label: d.label, target: d.target, ...restOf(d, ["label", "target"]) })),
      ...unreadDocuments(f.extra?.documents),
    ];
  }
  if ((kind === "campaign" || kind === "mission" || kind === "task") && f.tokenomics && Object.keys(f.tokenomics).length) {
    o.tokenomics = f.tokenomics;
  }
  // Free-form appended prose (decisions/rationale/sign-offs) — emitted for every kind when present.
  // Every mutating script rewrites the WHOLE file through this dump, so a field missing here is
  // destroyed by the next unrelated edit. Keep in step with entity-schema.ts `dumpEntity`.
  if (f.notes && f.notes.trim()) o.notes = f.notes;
  // Keys this schema does not model are re-emitted last, so a write never destroys content it did
  // not understand. The typed model always wins for a key this KIND owns — including when it chose
  // to omit one, which is how a field gets cleared. Carrying those back would make `notes: ""`
  // (or a cleared role/tokenomics) silently revert to whatever was last on disk.
  for (const [k, v] of Object.entries(f.extra ?? {})) {
    if (k in o || (KIND_KEYS[kind] ?? []).includes(k)) continue;
    o[k] = v;
  }
  return yamlDump(o, { lineWidth: -1, noRefs: true });
}

const emptyFields = (name = "") => ({ name, description: "", acceptanceCriteria: [], documents: [] });

// ── legacy `.md` fallback read (best-effort; supports mid-migration boards) ─────
function mdSection(text, label) {
  const m = new RegExp(`^##\\s+${label}\\s*$`, "m").exec(text);
  if (!m) return "";
  const rest = text.slice(m.index + m[0].length);
  const ends = [rest.search(/^##\s+/m), rest.search(/^<!--/m)].filter((n) => n >= 0);
  const body = (ends.length ? rest.slice(0, Math.min(...ends)) : rest).trim();
  return /^_\(.*\)_$/.test(body) ? "" : body;
}
/** Twin of `parseChecklist` in packages/board/src/checklist.ts: an indented other line continues the item above it. */
export function parseChecklist(s) {
  const out = [];
  let cur = null;
  let blanks = 0;
  for (const line of String(s ?? "").split(/\r?\n/)) {
    if (line.trim() === "") {
      blanks++;
      continue;
    }
    const m = /^\s*-\s*\[([ xX])\]\s*([\s\S]*)$/.exec(line);
    if (cur && !m && /^(?: {2}|\t)/.test(line)) {
      cur.text += "\n".repeat(blanks + 1) + line.replace(/^(?: {2}|\t)/, "").replace(/^(\s*)\\(\\*-\s*\[[ xX]\])/, "$1$2").trimEnd();
    } else {
      cur = m ? { text: m[2].trim(), done: m[1] !== " " } : null;
      if (cur) out.push(cur);
    }
    blanks = 0;
  }
  return out;
}
function loadEntityMd(text) {
  const f = emptyFields();
  const h = /^#\s+(.+?)\s*$/m.exec(text);
  f.name = h ? h[1].trim() : "";
  f.description = mdSection(text, "Description");
  const ac = mdSection(text, "Acceptance Criteria");
  f.acceptanceCriteria = parseChecklist(ac);
  const docs = mdSection(text, "Documents");
  for (const line of docs.split("\n")) {
    const m = line.match(/^\s*-\s*\[([^\]]*)\]\(([^)]+)\)/);
    if (m) f.documents.push({ label: (m[1] ?? "").trim() || m[2].trim(), target: m[2].trim() });
  }
  f.target = mdSection(text, "Target") || undefined;
  f.severity = (mdSection(text, "Severity") || undefined)?.toLowerCase();
  f.stepsToReproduce = mdSection(text, "Steps to Reproduce") || undefined;
  f.expected = mdSection(text, "Expected") || undefined;
  f.actual = mdSection(text, "Actual") || undefined;
  f.rca = mdSection(text, "RCA") || undefined;
  f.environment = mdSection(text, "Environment") || undefined;
  f.status = mapBoardStatus(mdSection(text, "Status")) || undefined;
  // Free-form prose appended below the managed block (decisions/rationale/sign-offs) — kept so an
  // edit that converts a legacy `.md` to yaml does not drop it. Mirrors write.ts `parseNotes`.
  f.notes = parseNotesMd(text);
  return f;
}

/** Non-structural `##` sections below the managed-block boundary, verbatim, or undefined. */
function parseNotesMd(md) {
  const marker = md.indexOf("Auto-generated by Octobots");
  if (marker < 0) return undefined;
  const close = md.indexOf("-->", marker);
  if (close < 0) return undefined;
  const STRUCTURAL = /^(Tasks|Bugs|Missions|Tokenomics|Sessions|Runs)\b/i;
  const kept = [];
  for (const part of md.slice(close + 3).split(/(?=^##[ \t]+)/m)) {
    const h = /^##[ \t]+(.+?)[ \t]*$/m.exec(part);
    if (h && STRUCTURAL.test(h[1] ?? "")) continue;
    const stripped = part.replace(/^##[ \t]+.*$/m, "").replace(/_\([^)]*\)_/g, "").trim();
    if (!stripped) continue;
    kept.push(part.trim());
  }
  return kept.join("\n\n").trim() || undefined;
}

// ── entity-file resolution (`<kind>.yaml`, falling back to `<kind>.md`) ─────────
/** Resolve a dir/file arg to `{ file, kind, format }`, or null. `kinds` limits which kinds to accept. */
export function resolveEntityFile(arg, kinds = ENTITY_KINDS) {
  if (!arg || !existsSync(arg)) return null;
  if (statSync(arg).isDirectory()) {
    for (const kind of kinds) {
      const y = join(arg, `${kind}.yaml`);
      if (existsSync(y)) return { file: y, kind, format: "yaml" };
      const m = join(arg, `${kind}.md`);
      if (existsSync(m)) return { file: m, kind, format: "md" };
    }
    return null;
  }
  const base = basename(arg);
  const km = base.match(/^(campaign|mission|task|bug)\.(yaml|md)$/);
  if (!km) return null;
  const kind = km[1];
  // A kind the caller did not ask for is NOT a match — returning it anyway let set-criterion.js
  // accept a bug.yaml, then drop the criterion on dump (bugs have no acceptance_criteria) while
  // still reporting success.
  if (!kinds.includes(kind)) return null;
  return { file: arg, kind, format: km[2] };
}

/** Read an entity's full fields from a resolved `{ file, format }`. */
export function readEntity(file, format) {
  const text = readFileSync(file, "utf8");
  return format === "yaml" ? loadEntity(text) : loadEntityMd(text);
}

/** Read just an entity folder's name (for matching by title). Prefers yaml, falls back to md heading. A yaml that cannot be read throws its own error with `file` set to the path. */
export function entityName(dir, kind) {
  const y = join(dir, `${kind}.yaml`);
  if (existsSync(y)) {
    try {
      return loadEntity(readFileSync(y, "utf8")).name;
    } catch (e) {
      // The same error, now saying which file it came from (set-status.js names it).
      if (e && typeof e === "object" && !("file" in e)) e.file = y;
      throw e;
    }
  }
  const m = join(dir, `${kind}.md`);
  if (existsSync(m)) {
    const h = /^#\s+(.+?)\s*$/m.exec(readFileSync(m, "utf8"));
    return h ? h[1].trim() : "";
  }
  return "";
}

/** Directory entries (folder names) under `p`, or []. */
export function childDirs(p) {
  return existsSync(p) ? readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];
}

/**
 * Resolve the entity `set-status.js <parent-dir|entity.yaml> "<title>" <state>` acts on: the parent
 * itself (campaign/mission self-status), else a child under missions/ | tasks/ | bugs/ whose name
 * equals `title` case-insensitively. Returns `{ dir, kind }`, or null when nothing matches.
 *
 * The ONE title-matching rule: set-status.js writes through it and the PostToolUse hooks
 * (work-log.mjs) verifies through it, so a hook can never believe a flip landed on
 * an entity the script did not touch.
 */
export function resolveStatusTarget(arg, title) {
  const parentDir = statSync(arg).isDirectory() ? arg : dirname(arg);
  const titleKey = String(title ?? "").trim().toLowerCase();
  const candidates = [];
  const self = resolveEntityFile(parentDir);
  if (self) candidates.push({ dir: parentDir, kind: self.kind });
  for (const [sub, kind] of [["missions", "mission"], ["tasks", "task"], ["bugs", "bug"]]) {
    for (const slug of childDirs(join(parentDir, sub))) candidates.push({ dir: join(parentDir, sub, slug), kind });
  }
  return candidates.find((c) => entityName(c.dir, c.kind).toLowerCase() === titleKey) ?? null;
}
