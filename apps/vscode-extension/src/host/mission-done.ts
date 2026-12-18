import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BoardHost } from "./board-host.js";
import { parsePrimerVersion } from "./octobots-skill.js";

export type MissionDoneResult = { ok: true } | { ok: false; message: string };

export interface MissionDoneOpts {
  board: BoardHost;
  workspaceFolderPath: string;
  scriptPath: string;
  nodePath: string;
  env: NodeJS.ProcessEnv;
}

/** The pack version that introduced the mission-done guard in set-status.js. */
const GUARD_PACK_VERSION = 65;

/** True when the workspace's installed primer is at the pack version that ships the guard. */
export function missionGuardApplies(workspaceFolderPath: string): boolean {
  try {
    const text = readFileSync(join(workspaceFolderPath, ".octobots", "hooks", "primer.mjs"), "utf8");
    const v = parsePrimerVersion(text);
    return v !== null && v >= GUARD_PACK_VERSION;
  } catch {
    return false;
  }
}

/** True when the workspace declares start checks (`.octobots/start-checks.json`): its opt-in. */
export function startChecksConfigured(workspaceFolderPath: string): boolean {
  return existsSync(join(workspaceFolderPath, ".octobots", "start-checks.json"));
}

export type SetStatusScriptResult = { ok: true; warnings: string[] } | { ok: false; message: string };

/**
 * Set a mission's, task's or bug's status through the pack's set-status.js, so its guards (plan review,
 * start checks, the mission done gate) apply exactly as they do for agents. Exit 3 is a refusal. Any
 * other exit, or the script being killed at `timeoutMs`, rejects with the script's output (for example
 * exit 2: a malformed start-checks.json, or a file changed under the checks). `warnings` are the
 * script's `warning:` lines on success.
 */
export function runSetStatusScript(
  opts: MissionDoneOpts,
  kind: "mission" | "task" | "bug",
  id: string,
  status: string,
  force?: string,
  timeoutMs = 60000,
): Promise<SetStatusScriptResult> {
  const entity = kind === "mission" ? opts.board.getMission(id) : kind === "task" ? opts.board.getTask(id) : opts.board.getBug(id);
  if (!entity) throw new Error(`${kind} not found: ${id}`);
  const title = "title" in entity ? entity.title : entity.name;
  // Target the entity's own folder (absolute): the script resolves the folder's own entity ("self")
  // first, so a parent or sibling with the same title can never be picked instead, and a legacy
  // <kind>.md entity resolves as well as a <kind>.yaml one.
  const dir = resolve(opts.board.artifactsRoot, entity.folderPath);
  const args = [opts.scriptPath, dir, title, status, ...(force ? [`--force=${force}`] : [])];
  return new Promise((resolvePromise, reject) => {
    execFile(opts.nodePath, args, { cwd: opts.workspaceFolderPath, env: opts.env, timeout: timeoutMs }, (err, stdout, stderr) => {
      const output = `${stdout}${stderr}`;
      if (!err) {
        try {
          opts.board.reconcile();
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
          return;
        }
        resolvePromise({ ok: true, warnings: stderr.split("\n").filter((l) => l.startsWith("warning:")) });
      } else if ((err as { code?: unknown }).code === 3) {
        resolvePromise({ ok: false, message: output });
      } else if ((err as { killed?: boolean }).killed) {
        // Killed at its limit: say so first; any output (say, a plan-review line) is only context.
        reject(new Error([`set-status.js timed out after ${timeoutMs} ms`, output.trim()].filter(Boolean).join("\n")));
      } else {
        reject(new Error(output.trim() || err.message));
      }
    });
  });
}

/**
 * How the extension runs a bundled pack script: with the editor's own runtime in Node mode
 * (`ELECTRON_RUN_AS_NODE=1`), so no `node` on PATH is needed. The environment is copied, never mutated.
 */
export function hostScriptOpts(board: BoardHost, workspaceFolderPath: string, scriptPath: string): MissionDoneOpts {
  return { board, workspaceFolderPath, scriptPath, nodePath: process.execPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } };
}

/**
 * Mark a mission done through the pack's set-status.js, so the completion gate is enforced exactly
 * as it is for agents. Exit 3 is the gate's refusal; any other failure is an error.
 */
export async function runMissionDone(opts: MissionDoneOpts, missionId: string, force?: string): Promise<MissionDoneResult> {
  const res = await runSetStatusScript(opts, "mission", missionId, "done", force);
  return res.ok ? { ok: true } : res;
}

/** The script's limit for a start move: above the 60-second budget all start checks share. */
const START_TIMEOUT_MS = 90000;

export const UNTRUSTED_START_MESSAGE = "trust this workspace to run its start checks (.octobots/start-checks.json)";

/**
 * The status dropdown's start-check entry (`DispatchCtx.startGuarded`): undefined when the workspace has
 * no `.octobots/start-checks.json`, so the plain board write is used. The checks run commands the
 * workspace committed, so an untrusted workspace is refused outright, never written without them.
 */
export function startGuard(
  opts: MissionDoneOpts & { isTrusted: () => boolean },
): ((kind: "mission" | "task" | "bug", id: string, status: string, force?: string) => Promise<SetStatusScriptResult>) | undefined {
  if (!startChecksConfigured(opts.workspaceFolderPath)) return undefined;
  return (kind, id, status, force) => {
    if (!opts.isTrusted()) return Promise.reject(new Error(UNTRUSTED_START_MESSAGE));
    return runSetStatusScript(opts, kind, id, status, force, START_TIMEOUT_MS);
  };
}
