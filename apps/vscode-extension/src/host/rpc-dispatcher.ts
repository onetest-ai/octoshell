import type { BoardHost } from "./board-host.js";
import type { AppearanceStore } from "./appearance-store.js";
import { basename } from "node:path";
import { ClaudeTranscriptSource, rollup } from "@octoshell/tokenomics";
import { mapBoardStatus } from "@octoshell/board";
import { rpcArgs, type RpcMethod, type RpcArgsOf, type RpcResultOf } from "../protocol/index.js";

export interface DispatchCtx {
  /** Board façade — serves all board read/create/edit/delete features with no DB. */
  board: BoardHost;
  /** globalState-backed appearance preferences (no daemon/appRuntime needed). */
  appearanceStore: AppearanceStore;
  /** Workspace folder path (the open folder), used for project:list. */
  workspaceFolderPath: string;
  /** Host-backed dialogs (vscode.window.showOpenDialog). */
  dialog: {
    openFiles: () => Promise<string[]>;
    openFolder?: () => Promise<string | null>;
    /** A modal confirmation: resolves true only when the user picks `actionLabel`. */
    confirm: (message: string, actionLabel: string) => Promise<boolean>;
    /** A non-modal warning: a set-status.js `warning:` line, such as a start check's warn exit. Optional: absent, warnings are dropped. */
    warn?: (message: string) => void;
  };
  /** Host editor capability — keeps this module free of a direct `vscode` import (testable). */
  editor: {
    openReadonly: (content: string, language?: string) => Promise<void>;
    openFile: (absPath: string) => Promise<void>;
  };
  /**
   * Marks a mission done through the pack's guarded set-status.js. Optional: absent when the
   * workspace's pack predates the guard, in which case the plain board write is used.
   */
  missionDone?: (missionId: string, force?: string) => Promise<{ ok: true } | { ok: false; message: string }>;
  /**
   * Moves a mission, task or bug into executing through the pack's set-status.js, which runs the
   * workspace's start checks (and a mission's plan review). Optional: absent when the workspace has no
   * `.octobots/start-checks.json`, in which case the plain board write is used. A rejection is an error
   * no override can pass: for example an untrusted workspace, a malformed config, a file changed while
   * the checks ran, or the script timing out.
   */
  startGuarded?: (
    kind: "mission" | "task" | "bug",
    id: string,
    status: string,
    force?: string,
  ) => Promise<{ ok: true; warnings: string[] } | { ok: false; message: string }>;
}

type RpcHandler<M extends RpcMethod> = (
  args: RpcArgsOf<M>,
  ctx: DispatchCtx,
) => RpcResultOf<M> | Promise<RpcResultOf<M>>;

export class RpcError extends Error {}

/** The `--force` reason every dropdown-confirmed override (plan review, start checks, done gate) records in the entity's notes. */
const DROPDOWN_FORCE_REASON = "confirmed in the extension's status dropdown";

/**
 * Set a status. A failed write (entity not found or unknown status) throws, so the UI shows it
 * instead of silently reverting to draft. Three moves are guarded, each with a modal confirm whose
 * Confirm retries with a recorded override and whose Cancel leaves the board untouched and returns the
 * stored status so the view can re-render it:
 * - with start checks configured (`startGuarded`), a task, bug or mission start runs set-status.js,
 *   which also covers a mission's plan review ("Start anyway");
 * - a mission done runs set-status.js's completion gate (`missionDone`, "Mark done anyway");
 * - otherwise a mission start without a plan review is refused by the plain write ("Start without a review").
 */
async function applyStatus(
  c: DispatchCtx,
  kind: "campaign" | "mission" | "task" | "bug",
  id: string,
  status: string,
): Promise<{ ok: true; status?: string }> {
  // Read once: the context's getters can change between the first run and the confirmed retry.
  const missionDone = c.missionDone;
  const startGuarded = c.startGuarded;
  if (kind !== "campaign" && startGuarded && mapBoardStatus(status) === "executing") {
    const first = await startGuarded(kind, id, status);
    if (first.ok) {
      for (const w of first.warnings) c.dialog.warn?.(w);
      return { ok: true };
    }
    // set-status.js reports a mission's plan review and its start checks in one refusal, so one confirm
    // answers all of them. The forced run re-runs the checks and records an override for each guard
    // that fails then (normally exactly the ones shown).
    const confirmed = await c.dialog.confirm(first.message, "Start anyway");
    if (!confirmed) {
      const stored = kind === "mission" ? c.board.getMission(id)?.status : kind === "task" ? c.board.getTask(id)?.status : c.board.getBug(id)?.status;
      return stored ? { ok: true, status: stored } : { ok: true };
    }
    const forced = await startGuarded(kind, id, status, DROPDOWN_FORCE_REASON);
    if (!forced.ok) throw new RpcError(forced.message);
    for (const w of forced.warnings) c.dialog.warn?.(w);
    return { ok: true };
  }
  if (kind === "mission" && status === "done" && missionDone) {
    const first = await missionDone(id);
    if (first.ok) return { ok: true };
    const confirmed = await c.dialog.confirm(first.message, "Mark done anyway");
    if (!confirmed) {
      const stored = c.board.getMission(id)?.status;
      return stored ? { ok: true, status: stored } : { ok: true };
    }
    const forced = await missionDone(id, DROPDOWN_FORCE_REASON);
    if (!forced.ok) throw new RpcError(forced.message);
    return { ok: true };
  }
  const res = c.board.setStatus(kind, id, status);
  if (res.ok) return { ok: true };
  const confirmed = await c.dialog.confirm(res.message, "Start without a review");
  if (!confirmed) {
    const stored = kind === "mission" ? c.board.getMission(id)?.status : undefined;
    return stored ? { ok: true, status: stored } : { ok: true };
  }
  const forced = c.board.setStatus(kind, id, status, { force: DROPDOWN_FORCE_REASON });
  if (!forced.ok) throw new RpcError(forced.message);
  return { ok: true };
}

const handlers: { [M in RpcMethod]: RpcHandler<M> } = {
  "project:list": (_a, c) => [{ id: "workspace", name: basename(c.workspaceFolderPath) }],

  // Reads transcripts off disk and prices them. Deliberately computed on demand
  // rather than cached: the board and the transcripts both move underneath us,
  // and a stale cost number is worse than a slightly slow one.
  "tokenomics:report": (_a, c) =>
    rollup({
      repoRoot: c.workspaceFolderPath,
      artifactsRoot: c.board.artifactsRoot,
      board: c.board.boardModel,
      source: new ClaudeTranscriptSource(c.workspaceFolderPath),
    }),
  "project:open": (_a, _c) => ({ ok: true }),
  "dialog:openFiles": (_a, c) => c.dialog.openFiles(),
  "dialog:openFolder": (_a, c) => (c.dialog.openFolder ? c.dialog.openFolder() : null),
  "settings:getAppearance": (_a, c) => c.appearanceStore.get(),
  "settings:setAppearance": (a, c) => { c.appearanceStore.set(a.value as never); return { ok: true }; },
  "campaign:list": (_a, c) => c.board.listCampaigns(),
  "campaign:create": (a, c) => c.board.createCampaign({ name: a.name }),
  "campaign:get": (a, c) => ({ campaign: c.board.getCampaign(a.campaignId), summary: c.board.campaignSummary(a.campaignId) }),
  "campaign:update": (a, c) => { c.board.updateBrief("campaign", a.campaignId, { description: a.description, acceptanceCriteria: a.acceptanceCriteria, target: a.target, notes: a.notes }); return { ok: true }; },
  "campaign:setStatus": (a, c) => applyStatus(c, "campaign", a.campaignId, a.status),
  "campaign:docs": (a, c) => c.board.campaignDocs(a.campaignId),
  "campaign:docs:createFile": (a, c) => ({ path: c.board.createCampaignDocFile(a.campaignId, a.name) }),
  "campaign:docs:addLink": (a, c) => c.board.addCampaignLink(a.campaignId, { url: a.url, title: a.title }),
  "campaign:docs:removeLink": (a, c) => { c.board.removeCampaignLink(a.campaignId, a.target); return { ok: true }; },
  "campaign:docs:addFile": (a, c) => c.board.addCampaignFile(a.campaignId, { path: a.path, label: a.label }),
  "campaign:delete": (a, c) => { c.board.deleteCampaign(a.campaignId); return { ok: true }; },
  "campaign:missions:sync": (a, c) => c.board.syncCampaignMissions(a.campaignId),
  "campaign:missions:create": (a, c) => c.board.createMissionsFromBoard(a.campaignId, a.missions),
  "mission:delete": (a, c) => { c.board.deleteMission(a.missionId); return { ok: true }; },
  "mission:list": (a, c) => c.board.listMissions(a.campaignId),
  "mission:get": (a, c) => c.board.getMission(a.missionId),
  "mission:update": (a, c) => { c.board.updateBrief("mission", a.missionId, { description: a.description, acceptanceCriteria: a.acceptanceCriteria, notes: a.notes }); return { ok: true }; },
  "mission:setStatus": (a, c) => applyStatus(c, "mission", a.missionId, a.status),
  "mission:syncTasks": (a, c) => c.board.syncMissionFromBoard(a.missionId),
  "mission:docs": (a, c) => c.board.missionDocs(a.missionId),
  "mission:docs:addLink": (a, c) => c.board.addMissionLink(a.missionId, { url: a.url, title: a.title }),
  "mission:docs:removeLink": (a, c) => { c.board.removeMissionLink(a.missionId, a.target); return { ok: true }; },
  "mission:docs:addFile": (a, c) => c.board.addMissionFile(a.missionId, { path: a.path, label: a.label }),
  "task:get": (a, c) => c.board.getTask(a.taskId),
  "task:list": (a, c) => c.board.listTasks(a.missionId),
  "task:create": (a, c) => c.board.createTask({ missionId: a.missionId, name: a.name }),
  "task:update": (a, c) => { c.board.updateBrief("task", a.taskId, { description: a.description, acceptanceCriteria: a.acceptanceCriteria, notes: a.notes }); return { ok: true }; },
  "task:setStatus": (a, c) => applyStatus(c, "task", a.taskId, a.status),
  "task:delete": (a, c) => { c.board.deleteTask(a.taskId); return { ok: true }; },
  "bug:get": (a, c) => c.board.getBug(a.bugId),
  "bug:list": (a, c) => c.board.listBugs(a.campaignId ? { campaignId: a.campaignId } : { missionId: a.missionId! }),
  "bug:create": (a, c) => c.board.createBug({ title: a.title, severity: a.severity, ...(a.campaignId ? { campaignId: a.campaignId } : { missionId: a.missionId! }) }),
  "bug:update": (a, c) => { c.board.updateBrief("bug", a.bugId, { name: a.title, severity: a.severity, description: a.description, stepsToReproduce: a.stepsToReproduce, expected: a.expected, actual: a.actual, rca: a.rca, environment: a.environment, notes: a.notes }); return { ok: true }; },
  "bug:setStatus": (a, c) => applyStatus(c, "bug", a.bugId, a.status),
  "bug:delete": (a, c) => { c.board.deleteBug(a.bugId); return { ok: true }; },
  "bug:sync": (a, c) => c.board.syncBugsFromBoard(a.campaignId ? { campaignId: a.campaignId } : { missionId: a.missionId }),
  "tests:list": (a, c) => c.board.listTests(a.campaignId, a.mission),
  "tests:coverage": (a, c) => c.board.testCoverage(a.missionId),
  "tests:summary": (a, c) => c.board.testSummary(a.campaignId),
  "tests:get": (a, c) => c.board.getTestCaseDetail(a.path),
  "tests:setStatus": (a, c) => c.board.setTestStatus(a.path, a.status, a.base),
};

/** Exported for the exhaustiveness test (Task 11). */
export const handlerMethods = Object.keys(handlers) as RpcMethod[];

export async function dispatch(method: string, rawArgs: unknown, ctx: DispatchCtx): Promise<unknown> {
  const handler = handlers[method as RpcMethod];
  if (!handler) throw new RpcError(`unknown method: ${method}`);
  const args = rpcArgs[method as RpcMethod].parse(rawArgs ?? {});
  return handler(args as never, ctx);
}
