// Start checks: commands a workspace declares in `.octobots/start-checks.json` that must pass before a
// task, bug or mission moves into `executing`. set-status.js runs them on a real move (the status
// dropdown runs set-status.js too); doctor.js validates the file with the same loader.
//
// The board owns WHEN to ask; the configured tool owns WHAT the answer is. Each check is an argv list
// run without a shell, in the entity's own checkout, with its exit code read as:
//   0 = pass, an exit listed in warnExitCodes = warn (the move goes ahead), anything else = fail.
// A timeout, a program that cannot start, more output than the spawn buffer holds (8 MiB), or a
// placeholder with no value also fail: a check that cannot run proves nothing. Output is kept to its
// first 64 KiB.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { entityName, resolveEntityFile } from "./entity-io.mjs";

export const START_CHECKS_PATH = join(".octobots", "start-checks.json");
export const CHECK_TIMEOUT_MS = 30000;
export const BUDGET_MS = 60000;
export const MAX_OUTPUT_BYTES = 65536;
/** What spawnSync may buffer before it kills the check; past it, the exit code is lost, so it fails. */
export const SPAWN_BUFFER_BYTES = 8 * 1024 * 1024;
export const REFUSAL_LINES = 20;
export const RECORD_LINE_MAX = 200;
export const OVERRIDE_HEADING = "Start check overridden";

const KINDS = ["task", "bug", "mission"];
const PLACEHOLDERS = ["campaign", "mission", "ref", "kind"];
const PLACEHOLDER_RE = /\{([A-Za-z_]+)\}/g;
// CSI sequences (colours, cursor moves) and OSC sequences (titles, links).
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/**
 * The workspace's checks, or null when it has no `.octobots/start-checks.json`. A file that is not
 * valid JSON or has the wrong shape throws an Error whose `.file` is the config path and whose message
 * is one line naming the file and the problem.
 */
export function loadStartChecks(root) {
  const file = join(root, START_CHECKS_PATH);
  if (!existsSync(file)) return null;
  const bad = (problem) => Object.assign(new Error(`${file}: ${problem}`), { file });
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw bad(`cannot read (${String(e?.code ?? e?.message ?? e)})`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad(`not valid JSON (${String(e?.message ?? e).split("\n")[0]})`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("expected an object");
  if (raw.version !== 1) throw bad(`version must be 1, got ${JSON.stringify(raw.version)}`);
  if (!Array.isArray(raw.checks)) throw bad("checks must be a list");
  const checks = raw.checks.map((c, i) => {
    const where = `checks[${i}]`;
    if (!c || typeof c !== "object" || Array.isArray(c)) throw bad(`${where} must be an object`);
    // The name appears in refusals and in the override record, one line each.
    // eslint-disable-next-line no-control-regex
    if (typeof c.name !== "string" || !c.name.trim() || c.name.length > 80 || /[\u0000-\u001f\u007f]/.test(c.name)) {
      throw bad(`${where}.name must be 1 to 80 characters with no control characters`);
    }
    if (!Array.isArray(c.kinds) || c.kinds.length === 0 || !c.kinds.every((k) => KINDS.includes(k))) {
      throw bad(`${where}.kinds must be a non-empty list of ${KINDS.join(", ")}`);
    }
    if (!Array.isArray(c.command) || c.command.length === 0 || !c.command.every((a) => typeof a === "string") || !c.command[0]) {
      throw bad(`${where}.command must be a non-empty list of strings`);
    }
    for (const a of c.command) {
      for (const [, name] of a.matchAll(PLACEHOLDER_RE)) {
        if (!PLACEHOLDERS.includes(name)) throw bad(`${where}.command has an unknown placeholder {${name}} (known: ${PLACEHOLDERS.map((p) => `{${p}}`).join(", ")})`);
      }
    }
    const warn = c.warnExitCodes ?? [];
    if (!Array.isArray(warn) || !warn.every((n) => Number.isInteger(n))) throw bad(`${where}.warnExitCodes must be a list of integers`);
    return { name: c.name, kinds: [...c.kinds], command: [...c.command], warnExitCodes: [...warn] };
  });
  return { checks };
}

/**
 * The placeholder values for the entity in `dir`, from the board's folders (never the caller's cwd):
 * the nearest campaign folder's name, the nearest mission's ref at or above the entity, and the
 * entity's own ref (title prefix first, then folder name). A value that cannot be found is null.
 * `title` is not a placeholder; it names the entity in a "has no value" failure. A mission file above
 * the entity that cannot be read throws (with `.file`), rather than quietly leaving `{mission}` empty.
 */
export function entityContext(dir, kind, title) {
  let campaign = null;
  let mission = null;
  for (let d = resolve(dir); d !== parse(d).root && basename(d) !== ".octobots"; d = dirname(d)) {
    if (mission === null && resolveEntityFile(d, ["mission"])) {
      mission = entityRef("mission", d === resolve(dir) ? title : entityName(d, "mission"), d);
    }
    if (resolveEntityFile(d, ["campaign"])) {
      campaign = basename(d);
      break;
    }
  }
  return { campaign, mission, ref: entityRef(kind, title, dir), kind, title };
}

/**
 * An entity's ref (`T3.1`, `M3`, `B5.1`, `B1`) from its title prefix, else from its folder name
 * (`t3-1-login`, `m6b-sync`, `b5-1-crash`), else null. Only the kind's own letter counts: a task titled
 * "M3 follow-up" has no ref. A task needs the dotted part; a mission never has one.
 */
function entityRef(kind, title, dir) {
  const letter = { task: "T", mission: "M", bug: "B" }[kind];
  const dot = { task: "(\\d+)", mission: null, bug: "(\\d+)?" }[kind];
  const fromTitle = new RegExp(`^${letter}(\\d+[a-z]?)${dot ? `(?:\\.${dot})${kind === "task" ? "" : "?"}` : ""}(?=[\\s:\\-]|$)`, "i").exec(String(title ?? "").trim());
  const fromFolder = new RegExp(`^${letter}(\\d+[a-z]?)${dot ? `(?:-${dot})${kind === "task" ? "" : "?"}` : ""}(?=-|$)`, "i").exec(basename(dir));
  const m = fromTitle ?? fromFolder;
  if (!m) return null;
  return `${letter}${m[1].toLowerCase()}${m[2] ? `.${m[2]}` : ""}`;
}

/**
 * Fill a check's argv. Each placeholder is replaced once, inside the config's own argument (a value
 * containing `{campaign}` is never substituted again). An argument whose placeholder has no value is
 * dropped when it is the whole LAST argument or a whole `--<name>={x}` argument; anywhere else (an
 * empty one before it included) the check cannot run: `{ error }`. Dropping more than the last would
 * shift the meaning of the arguments before it.
 */
function fillCommand(command, vars) {
  const label = vars.ref ?? vars.title ?? "this entity";
  const args = command.map((arg) => {
    const empty = [...arg.matchAll(PLACEHOLDER_RE)].map((m) => m[1]).find((n) => vars[n] === null || vars[n] === undefined || vars[n] === "");
    if (empty) {
      const option = new RegExp(`^--[\\w-]+=\\{${empty}\\}$`).test(arg);
      return { empty, whole: arg === `{${empty}}`, option };
    }
    return { value: arg.replace(PLACEHOLDER_RE, (_, n) => String(vars[n])) };
  });
  if (args.length && args.at(-1).whole) args.pop();
  const kept = [];
  for (const a of args) {
    if (a.option) continue;
    if (a.empty) return { error: `{${a.empty}} has no value for ${label}` };
    kept.push(a.value);
  }
  return { argv: kept };
}

/** The program to spawn: `node` is the running Node; a path is resolved against the workspace root. */
function programFor(name, root) {
  if (name === "node") return process.execPath;
  if (name.includes("/") || name.includes("\\")) return isAbsolute(name) ? name : resolve(root, name);
  return name;
}

function defaultRun(file, args, opts) {
  return spawnSync(file, args, { ...opts, encoding: "utf8", shell: false, windowsHide: true });
}

const clean = (s) => String(s ?? "").replace(ANSI_RE, "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");

/**
 * Run every check that applies to `kind`, in order, in `root`. Each check gets 30 seconds, and all of
 * them share 60; a check that would start after the budget is used fails without running. `run` and
 * `now` are injectable (tests); the defaults spawn without a shell and read the clock.
 * Returns one `{ name, outcome: "pass"|"warn"|"fail", code, output }` per applicable check.
 */
export function runStartChecks({ root, kind, vars, checks, run = defaultRun, now = Date.now }) {
  const start = now();
  const results = [];
  for (const check of checks) {
    if (!check.kinds.includes(kind)) continue;
    const filled = fillCommand(check.command, vars);
    if (filled.error) {
      results.push({ name: check.name, outcome: "fail", code: null, output: filled.error });
      continue;
    }
    const left = BUDGET_MS - (now() - start);
    if (left <= 0) {
      results.push({ name: check.name, outcome: "fail", code: null, output: `not run: the ${BUDGET_MS / 1000}-second start-check budget was used` });
      continue;
    }
    const [program, ...args] = filled.argv;
    const timeout = Math.min(CHECK_TIMEOUT_MS, left);
    const r = run(programFor(program, root), args, { cwd: root, timeout, maxBuffer: SPAWN_BUFFER_BYTES, env: process.env });
    const output = clean(`${r.stdout ?? ""}${r.stdout && r.stderr ? "\n" : ""}${r.stderr ?? ""}`).slice(0, MAX_OUTPUT_BYTES);
    const code = r.error?.code;
    if (code === "ETIMEDOUT") {
      results.push({ name: check.name, outcome: "fail", code: null, output: [`timed out after ${timeout} ms`, output].filter(Boolean).join("\n") });
    } else if (code === "ENOBUFS") {
      results.push({ name: check.name, outcome: "fail", code: null, output: [`output exceeded ${SPAWN_BUFFER_BYTES} bytes`, output].filter(Boolean).join("\n") });
    } else if (r.error || r.status === null || r.status === undefined) {
      const why = code === "ENOENT" ? "not found" : String(code ?? r.error?.message ?? (r.signal ? `killed by ${r.signal}` : "no exit status"));
      results.push({ name: check.name, outcome: "fail", code: null, output: [`cannot run "${program}": ${why}`, output].filter(Boolean).join("\n") });
    } else if (r.status === 0) {
      results.push({ name: check.name, outcome: "pass", code: 0, output });
    } else {
      results.push({ name: check.name, outcome: (check.warnExitCodes ?? []).includes(r.status) ? "warn" : "fail", code: r.status, output });
    }
  }
  return results;
}

/** Strip ANSI, collapse whitespace, cut to `max` characters and escape a leading `#`: one safe record line. */
export function flattenLine(s, max = RECORD_LINE_MAX) {
  let out = clean(s).replace(/\s+/g, " ").trim().slice(0, max);
  if (out.startsWith("#")) out = `\\${out}`;
  return out;
}

const firstLine = (r) => clean(r.output).split("\n").map((l) => l.trim()).find(Boolean) ?? (r.code !== null ? `exit ${r.code}` : "no output");

/** The refusal lines for the failed checks: `[<name>] (exit <n>)`, then up to 20 indented output lines. */
export function formatStartRefusal(failed) {
  const lines = [];
  for (const r of failed) {
    lines.push(`[${r.name}]${r.code !== null ? ` (exit ${r.code})` : ""}`);
    const out = clean(r.output).split("\n").filter((l) => l.trim());
    for (const l of out.slice(0, REFUSAL_LINES)) lines.push(`  ${l}`);
    if (out.length > REFUSAL_LINES) lines.push(`  ... ${out.length - REFUSAL_LINES} more lines`);
  }
  return lines;
}

/** One stderr line per warning: `warning: start check "<name>" (exit <n>): <first output line>`. */
export function warningLines(results) {
  return results.filter((r) => r.outcome === "warn").map((r) => `warning: start check "${r.name}" (exit ${r.code}): ${flattenLine(firstLine(r))}`);
}

/**
 * The notes record for a `--force` start past failed checks. Every interpolated value is flattened, so
 * nothing in a reason, name or output can put a heading (say `## Plan review (...)`) in column 0.
 */
export function overrideRecord(reason, failed, at) {
  const lines = [`## ${OVERRIDE_HEADING} (${at})`, flattenLine(reason, Infinity)];
  for (const r of failed) lines.push(`Failed: ${flattenLine(r.name)}: ${flattenLine(firstLine(r))}`);
  return lines.join("\n");
}
