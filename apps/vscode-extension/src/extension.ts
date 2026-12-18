import { missionGuardApplies, runMissionDone, startGuard } from "./host/mission-done.js";
import { join, basename } from "node:path";
import * as vscode from "vscode";
import { openBoard } from "./host/board-host.js";
import { AppearanceStore } from "./host/appearance-store.js";
import { LEGACY_WORKFLOW_VIEW_TYPE, legacyWorkflowPanelSerializer } from "./host/panel-serializers.js";
import { EntityPanelManager, CAMPAIGN_VIEW_TYPE, MISSION_VIEW_TYPE, TASK_VIEW_TYPE, BUG_VIEW_TYPE, TEST_CASE_VIEW_TYPE } from "./host/entity-panel-manager.js";
import { TokenomicsPanel } from "./host/tokenomics-panel.js";
import { isCampaignRun, renderReportHtml, type Report as TokenomicsReport } from "@octoshell/tokenomics";
import { CampaignsTree, OPEN_TEST_FILE_COMMAND, OPEN_TEST_CASE_COMMAND, testFileToOpen } from "./host/campaigns-tree.js";
import { dispatch, type DispatchCtx } from "./host/rpc-dispatcher.js";
import { registerBoardWatcher } from "./host/board-watcher.js";
import { packStatus, installPack, OCTOBOTS_PACK_VERSION } from "./host/octobots-skill.js";
import { loadShippedStore, decideLocalChanges, installCompletionMessage, shouldPromptOnActivation } from "./host/pack-deviations.js";
import { prepareInstall, installFailureMessage } from "./host/pack-install-guard.js";
import { readPending } from "./host/pack-updates.js";
import { claudeHooksRegistered } from "./host/octobots-hooks.js";
import { toolsStatus } from "./host/octobots-tools.js";
import { launchSdlcBundleInstall } from "./host/sdlc-bundles-command.js";
import { launchInstallGraph, launchRebuildGraph } from "./host/octograph-command.js";
import { launchDoctor } from "./host/octobots-doctor-command.js";

/** The bundled pack resources directory — the source side of every pack install. */
function packSrcRoot(context: vscode.ExtensionContext): string {
  return vscode.Uri.joinPath(context.extensionUri, "resources", "octobots-pack").fsPath;
}

/**
 * Explicit-only install of the bundled octobots pack (skills + primer + tokenomics) into
 * <workspace>/.claude.
 *
 * Hooks get their own question. They are not payload the user can ignore: the session primer runs
 * on every session start, and the work-log hook runs after every Bash tool call, a process per call.
 * Installing that silently changes how the repo's agents behave, which is the user's call to make,
 * not ours. Asked only when they are not already registered; when they are, the install just
 * refreshes them (and repairs any duplicates an older version left).
 */
async function installOctobotsPack(context: vscode.ExtensionContext, repoRoot: string): Promise<void> {
  try {
    const src = packSrcRoot(context);
    const prepared = prepareInstall(
      loadShippedStore(vscode.Uri.joinPath(context.extensionUri, "resources", "shipped-skills.json.br").fsPath),
    );
    // Before any modal or question: with no store the install cannot act on an answer.
    if ("error" in prepared) {
      void vscode.window.showErrorMessage(prepared.error);
      return;
    }
    const { store } = prepared;

    // First, before any other question and before any write: what to do with pack skills this
    // workspace changed. Cancel or Escape installs nothing. The extension never starts an agent; the
    // pack's SessionStart hook tells the next session to run octobots-doctor.
    const decision = await decideLocalChanges(packStatus(repoRoot, OCTOBOTS_PACK_VERSION, store), OCTOBOTS_PACK_VERSION, (message, detail, buttons) =>
      vscode.window.showWarningMessage(message, { modal: true, detail }, ...buttons),
    );
    if (decision.cancelled) return;

    const alreadyHooked = claudeHooksRegistered(repoRoot);

    let hooks: boolean | undefined;
    if (!alreadyHooked) {
      const answer = await vscode.window.showInformationMessage(
        "Octobots: also install the session hooks? They run the primer at session start and a " +
          "work-log hook after every Bash tool call. The pack works without them.",
        { modal: false },
        "Install hooks",
        "Skip hooks",
      );
      if (answer === undefined) return; // dismissed — install nothing rather than guess
      hooks = answer === "Install hooks";
    }

    // The tools step is asked separately because it is the only one that needs the NETWORK: it
    // installs the pinned `ccusage` into `.octobots/tools` once, so tokenomics stops paying an `npx`
    // re-resolution on every call (measured 823ms vs 29ms). Declining is a real choice — everything
    // still works through the npx fallback, just slowly, and the doctor says so.
    let tools: boolean | undefined;
    if (!toolsStatus(repoRoot).ccusage) {
      const answer = await vscode.window.showInformationMessage(
        "Octobots: install the tokenomics CLI (ccusage) into this workspace? One ~340ms download, " +
          "reused after that. Without it every usage call re-resolves it through npx (~823ms each).",
        { modal: false },
        "Install",
        "Skip",
      );
      if (answer !== undefined) tools = answer === "Install";
    }

    const res = installPack(src, repoRoot, {
      store,
      ...(decision.localChanges === undefined ? {} : { localChanges: decision.localChanges }),
      ...(hooks === undefined ? {} : { hooks }),
      ...(tools === undefined ? {} : { tools }),
    });
    if (res.error) {
      void vscode.window.showErrorMessage(`Octobots: nothing was installed (${res.error}).`);
      return;
    }
    void vscode.window.showInformationMessage(installCompletionMessage(res, OCTOBOTS_PACK_VERSION));
  } catch (err) {
    void vscode.window.showErrorMessage(installFailureMessage(err));
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    vscode.window.showWarningMessage("Octobots: open a folder to get started.");
    return;
  }
  const fsPath = folder.uri.fsPath;

  const repoRoot = folder.uri.fsPath;

  context.subscriptions.push(
    vscode.commands.registerCommand("octoshell.installOctobotsWorkflowSkill", () => {
      void installOctobotsPack(context, repoRoot);
    }),
    vscode.commands.registerCommand("octoshell.installSdlcBundle", () =>
      launchSdlcBundleInstall(repoRoot, false),
    ),
    vscode.commands.registerCommand("octoshell.updateSdlcBundle", () =>
      launchSdlcBundleInstall(repoRoot, true),
    ),
    vscode.commands.registerCommand("octoshell.installGraph", () =>
      launchInstallGraph(packSrcRoot(context), repoRoot),
    ),
    vscode.commands.registerCommand("octoshell.rebuildGraph", () => launchRebuildGraph(repoRoot)),
    vscode.commands.registerCommand("octoshell.doctor", () => launchDoctor(packSrcRoot(context), repoRoot)),
  );

  // Explicit-only: on open, if the pack (skill + planning agents) is missing/outdated, PROMPT —
  // never write without the user's click. Shown at most once per activation.
  void (async () => {
    const store = loadShippedStore(vscode.Uri.joinPath(context.extensionUri, "resources", "shipped-skills.json.br").fsPath);
    const st = packStatus(repoRoot, OCTOBOTS_PACK_VERSION, store);
    if (!shouldPromptOnActivation(st, readPending(repoRoot), OCTOBOTS_PACK_VERSION)) return;
    // No store: an "Install?" prompt here would only lead to the store error, so show that instead.
    const prepared = prepareInstall(store);
    if ("error" in prepared) {
      void vscode.window.showErrorMessage(prepared.error);
      return;
    }
    const verb = st.installed ? "update" : "install";
    const Verb = `${verb[0]!.toUpperCase()}${verb.slice(1)}`;
    const choice = await vscode.window.showInformationMessage(
      `Octobots pack isn't ${st.installed ? "up to date" : "installed"} for this repo. ${Verb} it so planning agents understand campaigns/missions/tasks?`,
      "Install",
      "Not now",
    );
    if (choice === "Install") await installOctobotsPack(context, repoRoot);
  })();

  // Opens the board: one-time md→yaml entity migration (idempotent), then the initial load, which
  // stamps missing task/bug id-markers and emits entities:changed. Never touches `workflows/`.
  const board = openBoard(join(fsPath, ".octobots"));
  const appearanceStore = new AppearanceStore(context.globalState);
  const dispatchCtx: DispatchCtx = {
    board,
    appearanceStore,
    workspaceFolderPath: fsPath,
    dialog: {
      openFiles: async () => {
        const picks = await vscode.window.showOpenDialog({ canSelectMany: true });
        return picks?.map((u) => u.fsPath) ?? [];
      },
      confirm: async (message: string, actionLabel: string) => {
        const choice = await vscode.window.showWarningMessage(message, { modal: true }, actionLabel);
        return choice === actionLabel;
      },
      warn: (message: string) => {
        void vscode.window.showWarningMessage(message);
      },
      openFolder: async () => {
        const picks = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false });
        return picks?.[0]?.fsPath ?? null;
      },
    },
    // A getter, so it is evaluated per access: installing the pack mid-session enables the guard
    // without a reload, and a workspace whose pack predates it keeps the plain board write.
    get missionDone() {
      if (!missionGuardApplies(fsPath)) return undefined;
      return (missionId: string, force?: string) =>
        runMissionDone(
          {
            board,
            workspaceFolderPath: fsPath,
            scriptPath: context.asAbsolutePath("resources/octobots-pack/skill/mission-planner/scripts/set-status.js"),
            nodePath: process.execPath,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
          },
          missionId,
          force,
        );
    },
    // Evaluated per access, like missionDone: adding .octobots/start-checks.json mid-session turns the
    // checks on without a reload. The extension's own bundled set-status.js runs them, so no pack-version
    // gate is needed; the file is the workspace's opt-in.
    get startGuarded() {
      return startGuard({
        board,
        workspaceFolderPath: fsPath,
        scriptPath: context.asAbsolutePath("resources/octobots-pack/skill/mission-planner/scripts/set-status.js"),
        nodePath: process.execPath,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        isTrusted: () => vscode.workspace.isTrusted,
      });
    },
    editor: {
      openReadonly: async (content: string, language?: string) => {
        const doc = await vscode.workspace.openTextDocument({ content, language: language ?? "log" });
        await vscode.window.showTextDocument(doc, { preview: true });
      },
      openFile: async (absPath: string) => {
        await vscode.window.showTextDocument(vscode.Uri.file(absPath));
      },
    },
  };
  const entityPanels = new EntityPanelManager(context, dispatchCtx);
  const tokenomicsPanel = new TokenomicsPanel(context, dispatchCtx);

  // Disk is the single source of truth. One debounced, git-quiescence-gated watcher over the whole
  // `.octobots` board tree does ONE disk re-parse after the tree settles — handling every
  // create/edit/delete (including bulk git checkout/stash/pop/rebase) without per-file reactive sync
  // that could churn state against a half-torn mid-operation tree.
  context.subscriptions.push(
    registerBoardWatcher({
      folder,
      board,
      repoRoot: folder.uri.fsPath,
    }),
  );

  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(CAMPAIGN_VIEW_TYPE, {
      async deserializeWebviewPanel(panel, state) {
        const id = (state as { id?: string } | undefined)?.id;
        if (id) entityPanels.adopt(panel, "campaign", id);
        else panel.dispose();
      },
    }),
    vscode.window.registerWebviewPanelSerializer(MISSION_VIEW_TYPE, {
      async deserializeWebviewPanel(panel, state) {
        const id = (state as { id?: string } | undefined)?.id;
        if (id) entityPanels.adopt(panel, "mission", id);
        else panel.dispose();
      },
    }),
    vscode.window.registerWebviewPanelSerializer(TASK_VIEW_TYPE, {
      async deserializeWebviewPanel(panel, state) {
        const id = (state as { id?: string } | undefined)?.id;
        if (id) entityPanels.adopt(panel, "task", id);
        else panel.dispose();
      },
    }),
    vscode.window.registerWebviewPanelSerializer(BUG_VIEW_TYPE, {
      async deserializeWebviewPanel(panel, state) {
        const id = (state as { id?: string } | undefined)?.id;
        if (id) entityPanels.adopt(panel, "bug", id);
        else panel.dispose();
      },
    }),
    vscode.window.registerWebviewPanelSerializer(TEST_CASE_VIEW_TYPE, {
      async deserializeWebviewPanel(panel, state) {
        const id = (state as { id?: string } | undefined)?.id;
        if (id) entityPanels.adopt(panel, "testCase", id);
        else panel.dispose();
      },
    }),
    vscode.window.registerWebviewPanelSerializer(LEGACY_WORKFLOW_VIEW_TYPE, legacyWorkflowPanelSerializer),
  );

  const campaignsTree = new CampaignsTree(board);
  // Refresh the campaigns tree when the board changes on disk. The only disk watcher stays
  // scoped to `.octobots/`.
  const boardRefreshHandler = (): void => {
    campaignsTree.refresh();
  };
  board.on("entities:changed", boardRefreshHandler);
  context.subscriptions.push({ dispose: () => board.off("entities:changed", boardRefreshHandler) });

  const campaignsView = vscode.window.createTreeView("octoshell.campaigns", { treeDataProvider: campaignsTree });
  campaignsView.onDidChangeVisibility((e) => {
    if (e.visible) { board.reconcile(); campaignsTree.refresh(); }
  });

  context.subscriptions.push(
    campaignsView,
    vscode.commands.registerCommand("octoshell.openTokenomics", () => tokenomicsPanel.open()),
    vscode.commands.registerCommand("octoshell.exportTokenomicsReport", async () => {
      // The export is the artefact a cost submission attaches, so it is written
      // where the user chooses rather than buried in the workspace.
      const report = (await dispatch("tokenomics:report", {}, dispatchCtx)) as TokenomicsReport;
      if (report.runs.length === 0) {
        void vscode.window.showWarningMessage(
          "Octobots: nothing measured yet — no missions have attributable agent transcripts.",
        );
        return;
      }
      const target = await vscode.window.showSaveDialog({
        title: "Export tokenomics report",
        defaultUri: vscode.Uri.file(join(fsPath, "tokenomics-report.html")),
        filters: { HTML: ["html"] },
      });
      if (!target) return;
      await vscode.workspace.fs.writeFile(target, Buffer.from(renderReportHtml(report), "utf8"));
      const campaignRows = report.runs.filter(isCampaignRun).length;
      const missionRows = report.runs.length - campaignRows;
      const open = await vscode.window.showInformationMessage(
        `Octobots: wrote ${missionRows} missions${campaignRows ? ` + ${campaignRows} campaign rows` : ""} to ${basename(target.fsPath)}.`,
        "Open",
      );
      if (open === "Open") await vscode.env.openExternal(target);
    }),
    vscode.commands.registerCommand("octoshell.refreshCampaigns", () => {
      board.reconcile();
      campaignsTree.refresh();
    }),
    // Clicking a tree item opens only the entity panel.
    vscode.commands.registerCommand("octoshell.openCampaignById", (id: string) => entityPanels.openCampaign(id)),
    vscode.commands.registerCommand("octoshell.openMissionById", (id: string) => entityPanels.openMission(id)),
    vscode.commands.registerCommand("octoshell.openTaskById", (id: string) => entityPanels.openTask(id)),
    // A Tests-node leaf opens its markdown file through the same openFile the dispatcher's editor uses. Any caller
    // can run a command, so the path must be a TC file inside this board; anything else is ignored silently.
    vscode.commands.registerCommand(OPEN_TEST_FILE_COMMAND, async (arg: unknown) => {
      const abs = testFileToOpen(board.artifactsRoot, arg);
      if (abs) await dispatchCtx.editor.openFile(abs);
    }),
    // A TC leaf (and a mission panel's TC row) opens the TC's panel. Its argument is the TC's board-relative path, joined
    // under the board and guarded by the panel manager like openTestFile's; the raw file is the panel's Open source file.
    vscode.commands.registerCommand(OPEN_TEST_CASE_COMMAND, (arg: unknown) => { entityPanels.openTestCase(arg); }),
    vscode.commands.registerCommand("octoshell.openBugById", (id: string) => entityPanels.openBug(id)),
    vscode.commands.registerCommand("octoshell.newCampaign", async () => {
      const name = await vscode.window.showInputBox({ prompt: "Campaign name", placeHolder: "e.g. Q3 Rollout" });
      if (!name) return;
      try {
        const campaign = (await dispatch("campaign:create", { name }, dispatchCtx)) as { id: string };
        campaignsTree.refresh();
        entityPanels.openCampaign(campaign.id);
      } catch (err) {
        vscode.window.showErrorMessage(`Octobots: could not create campaign — ${(err as Error).message}`);
      }
    }),
    vscode.commands.registerCommand("octoshell.newMissionInCampaign", async (node?: { campaign?: { id: string } }) => {
      const campaignId = node?.campaign?.id;
      if (!campaignId) return;
      const title = await vscode.window.showInputBox({ prompt: "Mission title", placeHolder: "e.g. Implement login flow" });
      if (!title) return;
      try {
        await dispatch("campaign:missions:create", { campaignId, missions: [{ title, description: "" }] }, dispatchCtx);
        campaignsTree.refresh();
      } catch (err) {
        vscode.window.showErrorMessage(`Octobots: could not create mission — ${(err as Error).message}`);
      }
    }),
    vscode.commands.registerCommand("octoshell.deleteCampaign", async (node?: { campaign?: { id: string; name: string } }) => {
      const c = node?.campaign;
      if (!c) return;
      const pick = await vscode.window.showWarningMessage(
        `Delete campaign "${c.name}" and its missions? This cannot be undone.`,
        { modal: true }, "Delete",
      );
      if (pick !== "Delete") return;
      try {
        await dispatch("campaign:delete", { campaignId: c.id }, dispatchCtx);
        entityPanels.closeEntity("campaign", c.id);
        campaignsTree.refresh();
      } catch (err) {
        vscode.window.showErrorMessage(`Octobots: could not delete campaign — ${(err as Error).message}`);
      }
    }),
    vscode.commands.registerCommand("octoshell.deleteMission", async (node?: { mission?: { id: string; title: string } }) => {
      const m = node?.mission;
      if (!m) return;
      const pick = await vscode.window.showWarningMessage(
        `Delete mission "${m.title}"? This cannot be undone.`,
        { modal: true }, "Delete",
      );
      if (pick !== "Delete") return;
      try {
        await dispatch("mission:delete", { missionId: m.id }, dispatchCtx);
        entityPanels.closeEntity("mission", m.id);
        campaignsTree.refresh();
      } catch (err) {
        vscode.window.showErrorMessage(`Octobots: could not delete mission — ${(err as Error).message}`);
      }
    }),
    vscode.commands.registerCommand("octoshell.deleteTask", async (node?: { task?: { id: string; name: string } }) => {
      const t = node?.task;
      if (!t) return;
      const pick = await vscode.window.showWarningMessage(
        `Delete task "${t.name}"? This cannot be undone.`,
        { modal: true }, "Delete",
      );
      if (pick !== "Delete") return;
      try {
        await dispatch("task:delete", { taskId: t.id }, dispatchCtx);
        entityPanels.closeEntity("task", t.id);
        campaignsTree.refresh();
      } catch (err) {
        vscode.window.showErrorMessage(`Octobots: could not delete task — ${(err as Error).message}`);
      }
    }),
    vscode.commands.registerCommand("octoshell.deleteBug", async (node?: { bug?: { id: string; title: string } }) => {
      const b = node?.bug;
      if (!b) return;
      const pick = await vscode.window.showWarningMessage(
        `Delete bug "${b.title}"? This cannot be undone.`,
        { modal: true }, "Delete",
      );
      if (pick !== "Delete") return;
      try {
        await dispatch("bug:delete", { bugId: b.id }, dispatchCtx);
        entityPanels.closeEntity("bug", b.id);
        campaignsTree.refresh();
      } catch (err) {
        vscode.window.showErrorMessage(`Octobots: could not delete bug — ${(err as Error).message}`);
      }
    }),
    vscode.commands.registerCommand("octoshell.addFileToCampaign", async (uri?: vscode.Uri) => {
      if (!uri) return;
      const campaigns = board.listCampaigns();
      if (campaigns.length === 0) {
        vscode.window.showInformationMessage("Octobots: create a campaign first.");
        return;
      }
      let campaignId = campaigns[0]!.id;
      if (campaigns.length > 1) {
        const pick = await vscode.window.showQuickPick(
          campaigns.map((c) => ({ label: c.name, id: c.id })),
          { placeHolder: "Add file to which campaign?" },
        );
        if (!pick) return;
        campaignId = pick.id;
      }
      try {
        await dispatch("campaign:docs:addFile", { campaignId, path: uri.fsPath, label: basename(uri.fsPath) }, dispatchCtx);
        entityPanels.refreshCampaign(campaignId);
        vscode.window.showInformationMessage(`Octobots: added ${basename(uri.fsPath)} to the campaign.`);
      } catch (err) {
        vscode.window.showErrorMessage(`Octobots: could not add file — ${(err as Error).message}`);
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("octoshell.openSettings", () =>
      vscode.commands.executeCommand("workbench.action.openSettings", "octoshell"),
    ),
  );

  console.log(`[octoshell] host NODE_MODULE_VERSION=${process.versions.modules}`);
}

export function deactivate(): void {
  // No persistent resources to clean up (no daemon/AppRuntime).
}
