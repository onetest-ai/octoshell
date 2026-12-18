// Generated from packages/tokenomics/src/attribution.ts. Do not edit.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const AMBIGUOUS = Symbol("ambiguous-task-label");
function makeAttributionContext(board, workLog = /* @__PURE__ */ new Map(), windows = []) {
  const missions = [...board.missions].sort(
    (a, b) => a.campaign < b.campaign ? -1 : a.campaign > b.campaign ? 1 : a.missionNum - b.missionNum || ((a.missionKey ?? "") < (b.missionKey ?? "") ? -1 : (a.missionKey ?? "") > (b.missionKey ?? "") ? 1 : 0)
  );
  const missionByTaskLabel = /* @__PURE__ */ new Map();
  for (const m of missions) {
    for (const t of m.tasks) {
      if (!t.id) continue;
      const seen = missionByTaskLabel.get(t.id);
      missionByTaskLabel.set(t.id, seen === void 0 || seen === m ? m : AMBIGUOUS);
    }
  }
  const campaigns = [...board.campaigns].sort(
    (a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0
  );
  return { missions, campaigns, missionByTaskLabel, workLog, windows };
}
function slugInBranch(slug, branch) {
  for (let at = branch.indexOf(slug); at !== -1; at = branch.indexOf(slug, at + 1)) {
    const before = at === 0 ? "" : branch[at - 1];
    const after = branch[at + slug.length] ?? "";
    if ((before === "" || before === "/" || before === "-") && (after === "" || after === "/" || after === "-")) return true;
  }
  return false;
}
function resolveAttribution(branch, sessionId, ctx) {
  for (const m of ctx.missions) {
    if (m.declaredBranches.includes(branch)) return { kind: "mission", mission: m, step: 1 };
  }
  const top = ctx.campaigns.filter((c) => c.slug && slugInBranch(c.slug, branch)).sort(
    (a, b) => b.slug.length - a.slug.length || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)
  )[0];
  if (top) {
    const inCampaign = ctx.missions.filter((m) => m.campaign === top.slug);
    const key = branch.match(/-m(\d+[a-z]?)\b/i)?.[1]?.toLowerCase();
    if (key) {
      const hit = inCampaign.find((m) => m.missionKey === key);
      if (hit) return { kind: "mission", mission: hit, step: 2 };
    } else if (inCampaign.length === 1 && inCampaign[0]) {
      return { kind: "mission", mission: inCampaign[0], step: 3 };
    }
  }
  const label = ctx.workLog.get(`${sessionId}|${branch}`);
  const logged = label ? ctx.missionByTaskLabel.get(label) : void 0;
  if (logged && logged !== AMBIGUOUS) return { kind: "mission", mission: logged, step: 4 };
  const declared = ctx.campaigns.find((c) => c.declaredBranches.includes(branch));
  if (declared) return { kind: "campaign", campaign: declared, step: 5 };
  if (top) return { kind: "campaign", campaign: top, step: 6 };
  return { kind: "unattributed", step: 7 };
}
function indexLoggedTasks(entries, ctx) {
  const byBranchOnly = { ...ctx, workLog: /* @__PURE__ */ new Map() };
  const index = /* @__PURE__ */ new Map();
  for (const e of entries) {
    const [, key, number] = /^T(\d+[a-z]?)\.(\d+)$/i.exec(e.task) ?? [];
    if (!key || !number) continue;
    const label = `T${key.toLowerCase()}.${number}`;
    const campaign = e.branch ? attributionLabels(resolveAttribution(e.branch, "", byBranchOnly)).campaign : null;
    let owner = ctx.missions.find(
      (m) => m.campaign === campaign && m.tasks.some((t) => t.id?.toLowerCase() === label.toLowerCase())
    );
    if (!owner) {
      const only = ctx.missionByTaskLabel.get(label);
      if (only && only !== AMBIGUOUS) owner = only;
    }
    if (!owner) continue;
    const list = index.get(e.sessionId) ?? [];
    list.push({ campaign: owner.campaign, mission: owner.id, number, branch: e.branch });
    index.set(e.sessionId, list);
  }
  return index;
}
function loggedTaskNumber(index, segment, mission) {
  const own = (index.get(segment.sessionId) ?? []).filter(
    (t) => t.campaign === mission.campaign && t.mission === mission.id
  );
  return (own.filter((t) => t.branch === segment.branch).at(-1) ?? own.at(-1))?.number ?? null;
}
function attributionLabels(target) {
  return {
    kind: target.kind,
    campaign: target.kind === "mission" ? target.mission.campaign : target.kind === "campaign" ? target.campaign.slug : null,
    mission: target.kind === "mission" ? target.mission.id : null,
    step: target.step
  };
}
function segmentAttribution(target, startedAt) {
  const { kind, campaign, mission, step } = attributionLabels(target);
  const ref = target.kind === "mission" ? target.mission.tracker ?? `${campaign}/${mission}` : campaign;
  return { kind, ref, step, started_at: startedAt };
}
function parsePlanId(plan) {
  const [campaign = "", rest = ""] = plan.split("/");
  return { campaign, missionKey: /^m(\d+[a-z]?)(?:-run-\d+)?$/i.exec(rest)?.[1]?.toLowerCase() ?? null };
}
function loadLedgerWindows(projectDir) {
  const dir = join(projectDir, ".agents", "telemetry", "delivery");
  const spans = /* @__PURE__ */ new Map();
  if (!existsSync(dir)) return [];
  for (const file of readdirSync(dir)) {
    if (!/^events-.*\.jsonl$/.test(file)) continue;
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (!e?.plan || !e.at || !e.event) continue;
      const { campaign, missionKey: planned } = parsePlanId(e.plan);
      const key = e.level === "mission" ? /^M(\d+[a-z]?)$/i.exec(e.ref ?? "")?.[1]?.toLowerCase() ?? planned : e.level === "task" ? /^T(\d+[a-z]?)\./i.exec(e.ref ?? "")?.[1]?.toLowerCase() ?? planned : null;
      if (!key || e.event === "created" || e.event === "estimated") continue;
      const span = spans.get(`${campaign}/${key}`) ?? {
        campaign,
        missionKey: key,
        start: null,
        end: null
      };
      if ((e.event === "dispatched" || e.event === "first_commit") && (!span.start || e.at < span.start))
        span.start = e.at;
      if (!span.end || e.at > span.end) span.end = e.at;
      spans.set(`${campaign}/${key}`, span);
    }
  }
  return [...spans.values()].flatMap(
    (s) => s.start && s.end && s.end >= s.start ? [{ ...s, start: s.start, end: s.end }] : []
  );
}
function resolveSegmentAttribution(segment, ctx) {
  const target = resolveAttribution(segment.branch, segment.sessionId, ctx);
  if (target.kind !== "unattributed" || segment.source !== "codex") return target;
  const start = Date.parse(segment.startedAt ?? segment.endedAt ?? "");
  const end = Date.parse(segment.endedAt ?? segment.startedAt ?? "");
  if (Number.isNaN(start) || Number.isNaN(end)) return target;
  const mid = (start + end) / 2;
  const hits = ctx.windows.flatMap((w) => {
    const mission = ctx.missions.find(
      (m) => m.campaign === w.campaign && m.missionKey === w.missionKey
    );
    return mission && mid >= Date.parse(w.start) && mid <= Date.parse(w.end) ? [mission] : [];
  });
  return hits.length === 1 && hits[0] ? { kind: "mission", mission: hits[0], step: 0 } : target;
}
export {
  attributionLabels,
  indexLoggedTasks,
  loadLedgerWindows,
  loggedTaskNumber,
  makeAttributionContext,
  resolveAttribution,
  resolveSegmentAttribution,
  segmentAttribution,
  slugInBranch
};
