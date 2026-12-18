import { existsSync, readFileSync, readdirSync, mkdirSync, copyFileSync, statSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installPrimer, registerClaudeHook, unregisterClaudeHook, claudeHookStatus, claudeHooksRegistered, hasDoneGuard, missionGateRegistered } from "./octobots-hooks.js";
import { installTokenomics, pricesKept, tokenomicsStatus, type PricesKept } from "./octobots-tokenomics.js";
import { installGraph, graphStatus } from "./octograph-install.js";
import { installStatusline, registerStatusline, unregisterStatusline, statuslineStatus } from "./octobots-statusline.js";
import { installTools, removeTools, toolsStatus } from "./octobots-tools.js";
import { parsePackVersionMarker } from "./pack-version-marker.js";
import { isJudgedPackPath, packFileEntryName, packFileRel, RETIRED_FILES, RETIRED_PACK_PATHS } from "./pack-files.js";
import { OCTOBOTS_SKILLS, RETIRED_SKILLS, RETIRED_SKILL_FILES } from "./pack-skills.js";
import { detectDeviations, recoverBase, recoverFileBase, GIT_BUDGET_MS, type Deviation, type ShippedStore } from "./pack-deviations.js";
import { assertRealPackUpdatesDir, pendingReconcile, readPending, readRegularBytes, readRegularText, writePending, pendingFile, type KeptEntry, type PendingEntry, type PendingRecord } from "./pack-updates.js";
import { carriedFrom, clearInputs, ensureGitignore, saveOverwritten, stageEntry, stagingDirRel, stagingPath, type CarriedBlock } from "./pack-staging.js";
import { parseSkillMarker, skillSha256 } from "./skill-marker.js";

/** Bump when the skill or either agent payload changes; covers the pack as one unit. */
export const OCTOBOTS_PACK_VERSION = 68;

export { OCTOBOTS_SKILLS };

/** Skill ids an agent needs to drive Octobots. Today every agent needs the whole pack. */
export function requiredSkillsForAgent(_agent: string): string[] {
  return [...OCTOBOTS_SKILLS];
}

/**
 * Read the `// octobots-pack-version: N` marker from the primer script; null if absent.
 * Delegates to the shared rule (`pack-version-marker.ts`) — same marker, one spelling.
 */
export function parsePrimerVersion(text: string): number | null {
  return parsePackVersionMarker(text);
}

export interface PackStatus {
  /** All payloads are present. A `57-local` skill counts as present; a skill new in this pack version may be missing. */
  installed: boolean;
  currentVersion: number;
  /** Every skill is at the pack version with a stored hash or RECONCILED, and every other payload is current. */
  upToDate: boolean;
  /**
   * `upToDate`, except for deviations (pending, kept or unchosen) and newer skills. True whenever
   * `upToDate` is: what is left to install is nothing, or only what the user's own changes block.
   */
  upToDateExceptLocal: boolean;
  /** Skills and files that differ from what the pack shipped, retired ones included. */
  deviations: Deviation[];
  /** Skills at `<N>+local` for this pack version, and files whose marker names the current body (entry names). */
  reconciled: string[];
  /** Skills staged for an agent to reconcile (`.octobots/pack-updates/pending.json`). */
  pendingReconcile: string[];
  /** Skills whose version is above the pack version. */
  newer: string[];
}

/** The earliest pack version `store` lists `skill` at, or null when it never shipped. */
function introducedIn(store: ShippedStore | null, skill: string): number | null {
  if (!store) return null;
  const at = Object.entries(store.versions).filter(([, per]) => per[skill]).map(([v]) => Number(v));
  return at.length === 0 ? null : Math.min(...at);
}

/**
 * True when a workspace may lack `skill` without being broken: the pack introduced it after the
 * version the workspace was installed at, or in the very version being checked (a bump in flight).
 * The installed version is the primer's `octobots-pack-version` marker (`installedAt`): every pack
 * version installs the primer, so it dates the workspace even when the missing skill cannot.
 */
function isNewSince(store: ShippedStore | null, skill: string, installedAt: number | null, currentVersion: number): boolean {
  const introduced = introducedIn(store, skill);
  if (introduced === null || introduced > currentVersion) return false;
  return introduced === currentVersion || (installedAt !== null && introduced > installedAt);
}

/**
 * Inspect the installed pack: installed only if all payloads exist; up-to-date only if all match.
 * `store` is the shipped-skills store (`loadShippedStore`); without it SKILL.md content cannot be
 * checked, so an integer version up to the pack version is taken at its word.
 */
export function packStatus(repoRoot: string, currentVersion = OCTOBOTS_PACK_VERSION, store: ShippedStore | null = null): PackStatus {
  const primer = join(repoRoot, ".octobots", "hooks", "primer.mjs");
  const report = detectDeviations(repoRoot, currentVersion, store);
  const base = {
    currentVersion,
    deviations: report.deviations,
    reconciled: report.reconciled,
    pendingReconcile: pendingReconcile(repoRoot),
    newer: report.newer,
  };
  const notInstalled = { installed: false, upToDate: false, upToDateExceptLocal: false, ...base };

  // The version the workspace was installed at, from the primer marker (null when unreadable).
  let installedAt: number | null = null;
  try { installedAt = parsePrimerVersion(readRegularText(primer, { noFollow: true })); } catch { /* unreadable: no exemption */ }

  // A missing skill the pack introduced after the workspace's installed version (or in the version
  // being checked) is "not yet installed", not a broken install; any other missing skill is broken.
  const missingNew: string[] = [];
  const markers = new Map<string, ReturnType<typeof parseSkillMarker> | null>();
  for (const s of OCTOBOTS_SKILLS) {
    const file = join(repoRoot, ".claude", "skills", s, "SKILL.md");
    if (!existsSync(file)) {
      if (!isNewSince(store, s, installedAt, currentVersion)) return notInstalled;
      missingNew.push(s);
      continue;
    }
    let m: ReturnType<typeof parseSkillMarker> | null;
    try { m = parseSkillMarker(readRegularText(file)); } catch { m = null; } // a FIFO must not hang activation
    // `57-local` and `57+local` count as present; only a file with no version line is unreadable.
    if (m === null || m.kind === "none") return notInstalled;
    markers.set(s, m);
  }
  // A skill that is none of deviated, newer or reconciled is the pack's own file for SOME version:
  // current only when that version is this one (an older pristine file is stale, a pack matter).
  const local = new Set([...report.deviations.map((d) => d.skill), ...report.newer, ...report.reconciled]);
  // A changed, reconciled or skipped primer.mjs or run.mjs keeps its own version marker, or has none:
  // that is a local matter (asked about through `deviations`), not a missing or stale payload.
  const localFile = (packPath: string): boolean => local.has(packFileEntryName(packPath)) || report.skipped.includes(packFileRel(packPath));
  const primerCurrent = installedAt === currentVersion || localFile("hooks/primer.mjs");
  // Hooks being ABSENT is a legitimate choice (they are opt-in). Settings being UNREADABLE is not
  // the same thing: we cannot tell what is registered, so we must not let "absent" stand in for
  // "fine" and report the pack up-to-date on a file we failed to parse.
  let claude: { present: boolean; current: boolean };
  let claudeReadable = true;
  let claudeRegistered = false;
  try { claude = claudeHookStatus(repoRoot, currentVersion); claudeRegistered = claudeHooksRegistered(repoRoot); }
  catch { claude = { present: false, current: false }; claudeReadable = false; }
  // The tokenomics CLI is pack payload too: the mission gate is told to run it, so a pack without
  // it is incomplete, not merely missing an extra.
  const tokenomics = tokenomicsStatus(repoRoot, currentVersion);
  const runLocal = localFile("tokenomics/run.mjs");
  if ((installedAt === null && !localFile("hooks/primer.mjs")) || (!tokenomics.present && !runLocal)) return notInstalled;
  // Graph (octograph, M6) is opt-in via its own "Install Graph" command — a workspace that never
  // ran it must not be reported not-installed just because this optional payload is absent. Once
  // installed, though, staleness feeds the same `upToDate` verdict a stale skill/primer/tokenomics
  // already drives: one drift mechanism, not a second one bolted on beside it.
  // Hooks are opt-in too (see `installPack`), so their ABSENCE is a legitimate choice, not a broken
  // install — treating it as one would report a workspace that declined them as uninstalled forever
  // and re-prompt on every open. Once present, staleness feeds `upToDate` exactly as graph's does,
  // which is what lets an upgrade repair the duplicate entries older versions left behind.
  const graph = graphStatus(repoRoot, currentVersion);
  const otherPayloadsCurrent =
    primerCurrent && claudeReadable && (!claudeRegistered || claude.current) &&
    (tokenomics.current || runLocal) && (!graph.present || graph.current);
  const stale = [...markers].filter(([s, m]) => !local.has(s) && !(m?.kind === "integer" && m.n === currentVersion));
  const upToDateExceptLocal = otherPayloadsCurrent && stale.length === 0 && missingNew.length === 0;
  const upToDate = upToDateExceptLocal && report.deviations.length === 0 && report.newer.length === 0;
  return { installed: true, upToDate, upToDateExceptLocal, ...base };
}

/** Recursively copy the pack directory `packDir` from `from` to `to`, except the pack paths in `keep`. Counts files written. */
function copyTree(from: string, to: string, packDir: string, keep: ReadonlySet<string>): number {
  let written = 0;
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const packPath = `${packDir}/${entry.name}`;
    if (keep.has(packPath)) continue;
    const f = join(from, entry.name);
    const t = join(to, entry.name);
    if (entry.isDirectory()) written += copyTree(f, t, packPath, keep);
    else if (statSync(f).isFile()) { copyFileSync(f, t); written++; }
  }
  return written;
}

/** What an install does with a pack skill's SKILL.md, or another judged pack file, changed in the workspace. */
export type LocalChanges = "reconcile" | "overwrite" | "keep";

export interface InstallOptions {
  hooks?: boolean;
  statusline?: boolean;
  tools?: boolean;
  /**
   * `reconcile` keeps each changed SKILL.md or judged pack file (`isJudgedPackPath`) and stages it
   * for an agent; `overwrite` saves it as overwritten-local.md and replaces it (a retired one is
   * deleted); `keep` leaves it and records that.
   *
   * These three are EXPLICIT choices, made in the install prompt, and each applies to every changed
   * skill, including one kept earlier. OMITTING the option is the DEFAULT install (also what any
   * non-interactive or activation install does): it reconciles changed skills like `reconcile`, except
   * that a skill the user chose to keep stays kept while its SKILL.md still has the sha256 it was
   * kept at ("Keep my changes is remembered"; decision 13(e)). A changed fork re-opens it. The
   * default is "preserve what the user decided", never a choice of its own, so the options are not
   * a four-way enum a prompt could pick.
   */
  localChanges?: LocalChanges;
  /**
   * The shipped-skill store (`loadShippedStore`), or null when it is missing or unreadable. Without
   * it a changed SKILL.md cannot be told from the pack's own, so the install writes nothing.
   */
  store: ShippedStore | null;
  /** Overrides the pack version for detection and staging (QA only: exercises a later version). */
  packVersion?: number;
}

export interface InstallResult {
  written: number;
  hooksRegistered: boolean;
  statusline: "registered" | "foreign" | "skipped";
  tools: "installed" | "failed" | "skipped";
  /** Skills and files (entry names) staged for an agent to reconcile. */
  pending: string[];
  /** Skills and files the user chose to keep as they are. */
  kept: string[];
  /** Files in a retired skill's directory that the pack never shipped; left in place. Workspace-relative, with `/`. */
  keptFiles: string[];
  /** Judged paths that hold no readable regular file (a symlink, FIFO, directory): never read, written or deleted. */
  skipped: string[];
  /** The workspace's own prices.json, kept rather than replaced; absent when the pack's was installed. */
  prices?: PricesKept;
  /** Set when nothing was installed, and why. */
  error?: string;
}

export const STORE_MISSING = "shipped-skill store missing";

const skillDirOf = (repoRoot: string, name: string): string => join(repoRoot, ".claude", "skills", name);

/** Removes empty directories under `dir` (and `dir` itself) bottom-up, except the paths in `keep`. */
function pruneEmpty(dir: string, keep: ReadonlySet<string>): void {
  if (!existsSync(dir) || keep.has(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) pruneEmpty(join(dir, e.name), keep);
  if (readdirSync(dir).length === 0) rmdirSync(dir);
}

/** Every file left under `dir`, relative to `base`, with `/`. */
function filesUnder(dir: string, base: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p, base));
    else out.push(p.slice(base.length + 1).split(/[\\/]/).join("/"));
  }
  return out;
}

/**
 * Removes the files the pack shipped for a retired skill, except the pack paths in `keep`; returns
 * the files it left because the pack never shipped them (a kept one is pending or skipped instead).
 */
function removeRetiredSkill(repoRoot: string, name: (typeof RETIRED_SKILLS)[number], keep: ReadonlySet<string>): string[] {
  const dir = skillDirOf(repoRoot, name);
  if (!existsSync(dir)) return [];
  for (const rel of RETIRED_SKILL_FILES[name]) {
    if (!keep.has(`skill/${name}/${rel}`)) rmSync(join(dir, ...rel.split("/")), { force: true });
  }
  const keptRels = new Set([...keep].map(packFileRel));
  pruneEmpty(dir, new Set([...keptRels].map((rel) => join(repoRoot, ...rel.split("/")))));
  return existsSync(dir) ? filesUnder(dir, repoRoot).filter((rel) => !keptRels.has(rel)) : [];
}

/** sha256 of every judged file under `<srcRoot>/<packDir>`, by pack path: the files the writers below copy. */
function judgedHashes(srcRoot: string, packDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const dir = join(srcRoot, ...packDir.split("/"));
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const packPath = `${packDir}/${entry.name}`;
    if (entry.isDirectory()) Object.assign(out, judgedHashes(srcRoot, packPath));
    else if (isJudgedPackPath(packPath) && statSync(join(dir, entry.name)).isFile()) out[packPath] = skillSha256(readFileSync(join(dir, entry.name), "utf8"));
  }
  return out;
}

/**
 * Install the pack from `srcRoot` (the resources/octobots-pack dir) into <repoRoot>:
 * each skill → .claude/skills/<name>, the session primer and its Claude hook, and the tokenomics
 * CLI → .octobots/tokenomics. Skill dirs retired by a rename are removed first, so an upgrade never
 * leaves two copies on disk. The graph payload (`.claude/skills/graph/octograph.mjs`) is refreshed
 * here too, but only when already present — see `graphStatus`'s doc comment for why it's opt-in.
 *
 * A SKILL.md, or any other judged pack file, the workspace changed is handled per
 * `opts.localChanges` (see `InstallOptions`). Protection is per file: the rest of the directory
 * installs as usual, unchanged `RETIRED_FILES` inside it are removed and files the pack never shipped
 * are kept. A retired skill's directory loses only the files the pack shipped, unchanged; the rest is
 * kept and reported. A symlink, FIFO or directory at a judged path is left alone and reported.
 *
 * The pack installs **no agents**. Planning and execution run under whatever agent the user is
 * already in, driven by the skills; agent rosters belong to the repo, not to us.
 */
export function installPack(srcRoot: string, repoRoot: string, opts: InstallOptions): InstallResult {
  const { store } = opts;
  if (!store) {
    return { written: 0, hooksRegistered: false, statusline: "skipped", tools: "skipped", pending: [], kept: [], keptFiles: [], skipped: [], error: STORE_MISSING };
  }
  const packVersion = opts.packVersion ?? OCTOBOTS_PACK_VERSION;
  const choice: LocalChanges = opts.localChanges ?? "reconcile";
  const isDefault = opts.localChanges === undefined;
  // Rule-2 base recovery runs git synchronously, so the whole install shares ONE deadline: it blocks
  // the extension host for GIT_BUDGET_MS at most, however many skills are deviated.
  const gitDeadline = Date.now() + GIT_BUDGET_MS;

  const currentHashes: Record<string, string> = {};
  for (const name of OCTOBOTS_SKILLS) {
    const f = join(srcRoot, "skill", name, "SKILL.md");
    if (existsSync(f)) currentHashes[name] = skillSha256(readFileSync(f, "utf8"));
  }
  const currentFiles: Record<string, string> = {};
  for (const dir of [...OCTOBOTS_SKILLS.map((name) => `skill/${name}`), "hooks", "statusline", "tokenomics"]) {
    Object.assign(currentFiles, judgedHashes(srcRoot, dir));
  }
  const report = detectDeviations(repoRoot, packVersion, store, { currentHashes, currentFiles });
  // Where each deviation lives in the workspace, and where its pack (upstream) body is.
  const liveOf = (d: Deviation): string => d.file !== undefined ? join(repoRoot, ...packFileRel(d.file).split("/")) : join(skillDirOf(repoRoot, d.skill), "SKILL.md");
  const upstreamOf = (d: Deviation): string => d.file !== undefined ? join(srcRoot, ...d.file.split("/")) : join(srcRoot, "skill", d.skill, "SKILL.md");
  const upstreamShaOf = (d: Deviation): string | null => d.retired ? null : d.file !== undefined ? (currentFiles[d.file] ?? null) : (currentHashes[d.skill] ?? null);
  const prior = readPending(repoRoot);
  const priorEntry = (skill: string): PendingEntry | undefined => prior?.skills.find((e) => e.skill === skill);
  const priorVersion = (e: PendingEntry): number => Number(e.dir.match(/\/v(\d+)\//)?.[1] ?? prior?.packVersion ?? packVersion);
  const localBytes = new Map<string, Buffer>(report.deviations.map((d) => [d.skill, readRegularBytes(liveOf(d), { noFollow: d.file !== undefined })]));

  // Decide, before writing anything, what to stage: an entry that is unchanged is reused untouched.
  interface Plan { dev: Deviation; reuse: PendingEntry | null; base: ReturnType<typeof recoverBase>; upstream: Buffer | null; carried: CarriedBlock[]; replacedDir?: string }
  const plans: Plan[] = [];
  // Default install: a skill kept earlier whose SKILL.md is unchanged since is not staged again.
  const remembered = new Map<string, KeptEntry>();
  if (isDefault) {
    for (const dev of report.deviations) {
      const k = prior?.kept.find((e) => e.skill === dev.skill && e.sha256 === dev.sha256);
      if (k) remembered.set(dev.skill, k);
    }
  }
  if (choice === "reconcile") {
    for (const dev of report.deviations) {
      if (remembered.has(dev.skill)) continue;
      const dirRel = stagingDirRel(packVersion, dev.skill);
      const upstreamSha = upstreamShaOf(dev);
      const old = priorEntry(dev.skill);
      const unchanged = old !== undefined && old.dir === dirRel && old.localSha256 === dev.sha256 && old.localVersion === dev.version &&
        old.retired === dev.retired && old.upstreamSha256 === upstreamSha && prior?.packVersion === packVersion &&
        existsSync(join(repoRoot, ...dirRel.split("/"), "local.md")) && existsSync(join(repoRoot, ...dirRel.split("/"), "RECONCILE.md"));
      if (unchanged) { plans.push({ dev, reuse: old, base: null, upstream: null, carried: [] }); continue; }
      plans.push({
        dev,
        reuse: null,
        base: dev.file !== undefined
          ? recoverFileBase(repoRoot, dev.file, localBytes.get(dev.skill)!, packVersion, store, { gitDeadline })
          : recoverBase(repoRoot, dev.skill, localBytes.get(dev.skill)!, packVersion, store, { gitDeadline }),
        upstream: dev.retired ? null : readFileSync(upstreamOf(dev)),
        carried: carriedFrom(repoRoot, old?.dir ?? dirRel, old ? priorVersion(old) : packVersion),
        ...(old ? { replacedDir: old.dir } : {}),
      });
    }
  }

  // Before the first write: every staging folder this install may write or delete in must be a real
  // directory (throws on a planted symlink), so a refusal leaves the workspace untouched.
  assertRealPackUpdatesDir(repoRoot);
  for (const dev of report.deviations) stagingPath(repoRoot, stagingDirRel(packVersion, dev.skill));
  for (const e of prior?.skills ?? []) stagingPath(repoRoot, e.dir);

  const deviated = new Set(report.deviations.map((d) => d.skill));
  const replaced = new Set(choice === "overwrite" ? deviated : []);
  // Overwrite saves what it replaces FIRST: if that fails, nothing else has been touched.
  for (const dev of report.deviations) {
    if (replaced.has(dev.skill)) saveOverwritten(repoRoot, packVersion, dev.skill, localBytes.get(dev.skill)!);
  }

  // The files no writer and no removal may touch, by pack path: changed ones not replaced, reconciled
  // ones (whatever the choice, as a reconciled SKILL.md) and special ones.
  const keptPackPaths = new Set<string>();
  for (const d of report.deviations) if (d.file !== undefined && !replaced.has(d.skill)) keptPackPaths.add(d.file);
  for (const packPath of Object.keys(currentFiles)) if (report.reconciled.includes(packFileEntryName(packPath))) keptPackPaths.add(packPath);
  const skippedPaths = [...Object.keys(currentFiles), ...RETIRED_PACK_PATHS].filter((p) => report.skipped.includes(packFileRel(p)));
  for (const packPath of skippedPaths) keptPackPaths.add(packPath);
  /** The kept file names directly under a pack directory. */
  const keptIn = (dir: string): Set<string> => new Set([...keptPackPaths].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1)));

  // The mission-gate reminder goes only when set-status.js holds the done guard that replaced it: a
  // workspace keeping its own set-status.js would otherwise have neither until it is reconciled.
  const writesSetStatus = !report.newer.includes("mission-planner") && !keptPackPaths.has("skill/mission-planner/scripts/set-status.js");
  const gatePath = "hooks/mission-gate.mjs";
  const keepMissionGate = opts.hooks !== false && !writesSetStatus && !replaced.has(packFileEntryName(gatePath)) && !hasDoneGuard(repoRoot) && missionGateRegistered(repoRoot);
  // An older shipped body can import what this pack's status-flip.mjs no longer exports: use the last one.
  const lastGate = Object.keys(store.versions).map(Number).sort((a, b) => b - a).map((v) => store.versions[String(v)]?.[gatePath]?.at(-1)).find((h) => h !== undefined);
  const refreshGate = keepMissionGate && !keptPackPaths.has(gatePath) && lastGate !== undefined ? store.bodies[lastGate] : undefined;
  if (keepMissionGate) keptPackPaths.add(gatePath);

  let written = 0;
  if (refreshGate !== undefined) { writeFileSync(join(repoRoot, ...packFileRel(gatePath).split("/")), refreshGate); written++; }
  const keptFiles: string[] = [];
  const left = new Set([...deviated, ...report.newer]); // a retired skill left whole: changed, or newer than the pack
  for (const name of RETIRED_SKILLS) {
    if (left.has(name) && !replaced.has(name)) continue;
    keptFiles.push(...removeRetiredSkill(repoRoot, name, keptPackPaths));
  }
  for (const packPath of RETIRED_FILES) {
    if (!keptPackPaths.has(packPath)) rmSync(join(repoRoot, ...packFileRel(packPath).split("/")), { force: true });
  }
  // SKILL.md of a changed skill (kept or being reconciled) and of a reconciled one is protected; a
  // skill newer than the pack is not touched at all.
  const protectedSkills = new Set<string>([...report.reconciled, ...[...deviated].filter((s) => !replaced.has(s))]);
  for (const name of OCTOBOTS_SKILLS) {
    if (report.newer.includes(name)) continue;
    written += copyTree(
      join(srcRoot, "skill", name),
      skillDirOf(repoRoot, name),
      `skill/${name}`,
      protectedSkills.has(name) ? new Set([...keptPackPaths, `skill/${name}/SKILL.md`]) : keptPackPaths,
    );
  }

  // The pending record: one entry per skill, rebuilt from this install's results.
  const skills: PendingEntry[] = [];
  const kept: KeptEntry[] = [];
  const staged: string[] = [];
  for (const plan of plans) {
    const { dev } = plan;
    if (plan.reuse) { skills.push(plan.reuse); staged.push(dev.skill); continue; }
    skills.push(stageEntry({
      repoRoot, skill: dev.skill, ...(dev.file !== undefined ? { file: dev.file } : {}), packVersion, retired: dev.retired, localVersion: dev.version, localSha256: dev.sha256,
      base: plan.base, upstreamSha256: upstreamShaOf(dev), carried: plan.carried,
      localBytes: localBytes.get(dev.skill)!, upstreamBytes: plan.upstream,
      ...(plan.replacedDir ? { replacedDir: plan.replacedDir } : {}),
    }));
    staged.push(dev.skill);
  }
  // A file that cannot be read this time was neither answered nor undone: its record stays unchanged,
  // an older folder included, and the next install that can read it goes on from there.
  const skippedNames = new Set(skippedPaths.map(packFileEntryName));
  skills.push(...(prior?.skills ?? []).filter((e) => skippedNames.has(e.skill)));
  const keptSkipped = (prior?.kept ?? []).filter((e) => skippedNames.has(e.skill));
  // The entries are kept as they are, packVersion included: the choice was made for that pack
  // version, and the activation prompt asks again for a newer one.
  kept.push(...remembered.values(), ...keptSkipped);
  if (choice !== "reconcile") {
    for (const dev of report.deviations) {
      // Inputs of the entry (and of this version's folder) go; logs and saved local files stay.
      const old = priorEntry(dev.skill);
      if (old) clearInputs(repoRoot, old.dir);
      clearInputs(repoRoot, stagingDirRel(packVersion, dev.skill));
      if (choice === "keep") kept.push({ skill: dev.skill, packVersion, sha256: dev.sha256 });
    }
  }
  // Keep pending.json current once there is anything to record, or a record to bring up to date
  // (a malformed one is replaced from these results). A workspace that never had a changed skill
  // gets no `.octobots/pack-updates/` at all.
  if (skills.length > 0 || kept.length > 0 || existsSync(pendingFile(repoRoot))) {
    const rec: PendingRecord = { packVersion, skills, kept };
    writePending(repoRoot, rec);
  }
  if (existsSync(join(repoRoot, ".octobots", "pack-updates"))) ensureGitignore(repoRoot);

  written += installPrimer(srcRoot, repoRoot, keptIn("hooks"));
  const prices = pricesKept(srcRoot, repoRoot);
  written += installTokenomics(srcRoot, repoRoot, keptIn("tokenomics"));
  // Graph is opt-in (see `graphStatus`'s doc comment): a general pack (re)install only refreshes
  // an already-present graph payload, so re-running this after an upgrade is what clears the
  // staleness `packStatus` flagged — without silently installing graph into a workspace that
  // never asked for it via "Octobots: Install Graph".
  if (graphStatus(repoRoot, OCTOBOTS_PACK_VERSION).present) {
    written += installGraph(srcRoot, repoRoot);
  }
  // Hooks are OPT-IN, on the same doctrine as graph above: they run on every session start and
  // after every Bash tool call, so installing them into a workspace that never asked for them
  // changes how that repo's agents behave — and costs a process per tool call. `opts.hooks === true`
  // is an explicit yes; otherwise we only REFRESH hooks that are already registered, which is what
  // keeps upgrades (and the duplicate-entry repair in `registerClaudeHook`) working without ever
  // adding them behind the user's back. `opts.hooks === false` is a deliberate no — it clears ours.
  const already = claudeHooksRegistered(repoRoot);
  let hooksRegistered = false;
  if (opts.hooks === false) {
    unregisterClaudeHook(repoRoot);
  } else if (opts.hooks === true || already) {
    registerClaudeHook(repoRoot, OCTOBOTS_PACK_VERSION, keepMissionGate);
    hooksRegistered = true;
  }
  // The status line follows the hooks rule exactly — opt-in, refresh-if-present — with one addition:
  // `statusLine` holds a SINGLE entry, so registering ours over a status line we did not write would
  // delete it irrecoverably. `registerStatusline` refuses that case and reports `foreign` instead.
  const slBefore = statuslineStatus(repoRoot, OCTOBOTS_PACK_VERSION);
  let statusline: "registered" | "foreign" | "skipped" = "skipped";
  const slWanted = opts.statusline === true || (opts.statusline !== false && slBefore.registered);
  // Overwrite replaces a changed script even when it is not registered, else every install would
  // flag it again; it does not register it.
  if (slWanted || replaced.has(packFileEntryName("statusline/statusline.sh"))) {
    written += installStatusline(srcRoot, repoRoot, keptPackPaths.has("statusline/statusline.sh"));
  }
  if (opts.statusline === false) {
    unregisterStatusline(repoRoot);
  } else if (slWanted) {
    statusline = registerStatusline(repoRoot);
  }
  // `.octobots/tools` follows the same tri-state, with one difference that earns its own note: this
  // is the ONLY pack step that needs the network, so it is never attempted without an explicit yes,
  // and a failure is reported rather than raised — tokenomics still works via `npx`, just slowly.
  let tools: "installed" | "failed" | "skipped" = "skipped";
  if (opts.tools === false) {
    removeTools(repoRoot);
  } else if (opts.tools === true || toolsStatus(repoRoot).ccusage) {
    tools = installTools(repoRoot) ? "installed" : "failed";
  }
  return { written, hooksRegistered, statusline, tools, pending: staged, kept: kept.map((k) => k.skill), keptFiles, skipped: report.skipped, ...(prices ? { prices } : {}) };
}
