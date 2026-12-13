/**
 * The YAML entity schema — the on-disk shape of campaign/mission/task/bug files, replacing the
 * Markdown managed-block. Each entity folder holds ONE `<kind>.yaml`; children (tasks/bugs) are
 * folder-derived, so a parent never enumerates them. On-disk keys are snake_case; this module maps
 * them to the camelCase `EntityFields` the rest of the board uses, and back.
 */
import { load as yamlLoad, dump as yamlDump } from "js-yaml";

export type EntityKind = "campaign" | "mission" | "task" | "bug";

/** The canonical entity status values (unchanged from the Markdown model). */
export const ENTITY_STATUSES = ["draft", "executing", "awaitingApproval", "done", "failed", "cancelled"] as const;
export type EntityStatus = (typeof ENTITY_STATUSES)[number];

export interface AcceptanceCriterion {
  text: string;
  done: boolean;
  /** Any other keys found on the item, carried through untouched. */
  [extra: string]: unknown;
}
export interface DocumentLink {
  label: string;
  target: string;
  /** Any other keys found on the item, carried through untouched. */
  [extra: string]: unknown;
}
/** Authored planning estimate — an open map so it carries maturity/basis/note without a fixed list. */
export type Tokenomics = Record<string, unknown>;

/** The parsed fields of an entity file; which are present depends on the kind. */
export interface EntityFields {
  name: string;
  description: string;
  acceptanceCriteria: AcceptanceCriterion[]; // campaign/mission/task
  documents: DocumentLink[]; // campaign/mission
  status?: string; // campaign (settable) / task / bug
  role?: string; // task
  target?: string; // campaign
  severity?: string; // bug
  stepsToReproduce?: string; // bug
  expected?: string; // bug
  actual?: string; // bug
  rca?: string; // bug
  environment?: string; // bug
  tokenomics?: Tokenomics; // campaign / mission / task
  /** Free-form appended prose — recorded decisions, rationale, sign-offs. Preserved verbatim. */
  notes?: string;
  /**
   * Top-level keys this schema does not model, carried through a round-trip untouched. Every write
   * rewrites the whole file from these fields, so without this an unmodelled key is destroyed by the
   * next unrelated edit — which is how a campaign's `notes` decision record was lost.
   */
  extra?: Record<string, unknown>;
}

/** Which top-level keys each kind emits. A known key outside its kind's list is misplaced. */
export const KIND_KEYS: Record<EntityKind, readonly string[]> = {
  campaign: ["name", "status", "target", "description", "acceptance_criteria", "documents", "tokenomics", "notes"],
  mission: ["name", "status", "description", "acceptance_criteria", "documents", "tokenomics", "notes"],
  task: ["name", "status", "role", "description", "acceptance_criteria", "tokenomics", "notes"],
  bug: ["name", "status", "severity", "description", "steps_to_reproduce", "expected", "actual", "rca", "environment", "notes"],
};

/** The top-level keys this schema owns; anything else round-trips through `extra`. */
export const KNOWN_KEYS = new Set([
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
]);

function asString(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}
function optString(v: unknown): string | undefined {
  return typeof v === "string" && v.length ? v : undefined;
}
/** The item's keys minus the ones named — carried through so nothing on the item is dropped. */
function restOf(item: object, owned: string[]): Record<string, unknown> {
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
    if (!owned.includes(k)) rest[k] = v;
  }
  return rest;
}

/** True for a value that carries nothing — absent, blank, or an empty list/map. */
function isEmptyish(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v as object).length === 0;
  return false;
}

/**
 * Everything worth carrying across a round-trip: keys the schema does not know, plus keys it DOES
 * know that carry content. `dumpEntity` only re-emits what the kind did not already write, so a
 * known key lands here purely as a safety net for the kinds that do not own it (a `documents:` on a
 * task, say) — malformed, but never silently deleted. Empty values are skipped so a round-trip does
 * not litter every file with `documents: []`.
 */
function carryForward(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!KNOWN_KEYS.has(k) || !isEmptyish(v)) out[k] = v;
  }
  return out;
}
/** A value as one line of readable text: `key: value` pairs for a map, so nothing in it is lost. */
function describeValue(v: unknown): string {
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
 */
function parseCriterion(item: unknown): AcceptanceCriterion | null {
  if (item && typeof item === "object" && !Array.isArray(item) && !(item instanceof Date)) {
    if ("text" in item) {
      return { text: describeValue(item.text), done: Boolean((item as { done?: unknown }).done), ...restOf(item, ["text", "done"]) };
    }
    const keys = Object.keys(item);
    const values = Object.values(item);
    // A string an older dump spread into { 0: "a", 1: "b", ... }.
    if (keys.length && keys.every((k, i) => k === String(i)) && values.every((v) => typeof v === "string" && v.length === 1)) {
      return parseCriterion(values.join(""));
    }
    const text = describeValue(restOf(item, ["done"]));
    return text ? { text, done: Boolean((item as { done?: unknown }).done) } : null;
  }
  const s = describeValue(item).trim();
  const box = /^(?:[-*]\s+)?\[([ xX])\]\s*([\s\S]*)$/.exec(s);
  const text = box ? (box[2] ?? "") : s;
  return text ? { text, done: box ? box[1] !== " " : false } : null;
}

/** The `acceptance_criteria` value as criteria: a list, or a block of bullets, one text or a map in its place. */
function parseCriteria(v: unknown): AcceptanceCriterion[] {
  let items: unknown[] = [];
  if (Array.isArray(v)) items = v;
  else if (typeof v === "string") {
    const lines = v.split(/\r?\n/).filter((l) => l.trim());
    items = lines.every((l) => /^\s*[-*]\s+/.test(l)) ? lines.map((l) => l.replace(/^\s*[-*]\s+/, "")) : [v];
  } else if (v && typeof v === "object") {
    items = "text" in v ? [v] : Object.entries(v).map(([k, x]) => ({ [k]: x }));
  }
  return items.map(parseCriterion).filter((c): c is AcceptanceCriterion => c !== null);
}
/** A `documents` item the board can read: a map with a target, or the target alone as a plain string. */
function parseDocument(item: unknown): DocumentLink | null {
  if (typeof item === "string" && item.trim()) return { label: item.trim(), target: item.trim() };
  if (!item || typeof item !== "object" || !("target" in item)) return null;
  const target = asString(item.target);
  if (!target) return null;
  return { label: asString((item as { label?: unknown }).label) || target, target, ...restOf(item, ["label", "target"]) };
}
function parseDocuments(v: unknown): DocumentLink[] {
  return Array.isArray(v) ? v.map(parseDocument).filter((d): d is DocumentLink => d !== null) : [];
}
/** What `parseDocuments` could not read, so `dumpEntity` can write it back instead of deleting it. */
function unreadDocuments(v: unknown): unknown[] {
  if (Array.isArray(v)) return v.filter((item) => !isEmptyish(item) && !parseDocument(item));
  return isEmptyish(v) ? [] : [v];
}
function parseTokenomics(v: unknown): Tokenomics | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  // Every value is kept, scalar or not — dropping a nested block would silently lose an estimate's
  // breakdown on the next unrelated write.
  const out: Tokenomics = { ...(v as Record<string, unknown>) };
  return Object.keys(out).length ? out : undefined;
}

/** Parse a `<kind>.yaml` file body into typed fields. Missing keys default rather than throw. */
export function loadEntity(text: string): EntityFields {
  const raw = (yamlLoad(text) ?? {}) as Record<string, unknown>;
  return {
    name: asString(raw.name),
    description: asString(raw.description),
    acceptanceCriteria: parseCriteria(raw.acceptance_criteria),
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

/** Serialize typed fields to a `<kind>.yaml` body, emitting only the keys that kind uses, in a stable order. */
export function dumpEntity(kind: EntityKind, f: EntityFields): string {
  const o: Record<string, unknown> = { name: f.name };
  // Every entity persists its own status in its own file — no parent projection carries it.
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
      ...f.documents.map((d) => ({ label: d.label, target: d.target, ...restOf(d, ["label", "target"]) })),
      ...unreadDocuments(f.extra?.documents),
    ];
  }
  if ((kind === "campaign" || kind === "mission" || kind === "task") && f.tokenomics && Object.keys(f.tokenomics).length) {
    o.tokenomics = f.tokenomics;
  }
  // Free-form appended prose (decisions/rationale/sign-offs) — emitted for every kind when present.
  if (f.notes && f.notes.trim()) o.notes = f.notes;
  // Keys this schema does not model are re-emitted last, so a write never destroys content it did
  // not understand. The typed model always wins for a key this KIND owns — including when it chose
  // to omit one, which is how a field gets cleared. Carrying those back would make `notes: ""`
  // (or a cleared role/tokenomics) silently revert to whatever was last on disk.
  for (const [k, v] of Object.entries(f.extra ?? {})) {
    if (k in o || KIND_KEYS[kind].includes(k)) continue;
    o[k] = v;
  }
  return yamlDump(o, { lineWidth: -1, noRefs: true });
}
