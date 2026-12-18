import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The seven-step attribution contract. The pack copy is generated; never edit it. */
export interface AttributionMission {
  id: string;
  campaign: string;
  tracker?: string | null;
  missionKey: string | null;
  missionNum: number;
  declaredBranches: string[];
  tasks: { id: string | null }[];
}
export interface AttributionCampaign {
  slug: string;
  declaredBranches: string[];
}
export interface AttributionContext<
  M extends AttributionMission = AttributionMission,
  C extends AttributionCampaign = AttributionCampaign
> {
  windows: LedgerWindow[];
  missions: M[];
  campaigns: C[];
  /** `session|branch` -> task label. There is no bare-session key; task credit uses `indexLoggedTasks`. */
  workLog: Map<string, string>;
  missionByTaskLabel: Map<string, M | typeof AMBIGUOUS>;
}
export type AttributionTarget<
  M extends AttributionMission = AttributionMission,
  C extends AttributionCampaign = AttributionCampaign
> =
  | { kind: "mission"; mission: M; step: 0 | 1 | 2 | 3 | 4 }
  | { kind: "campaign"; campaign: C; step: 5 | 6 }
  | { kind: "unattributed"; step: 7 };

const AMBIGUOUS = Symbol("ambiguous-task-label");

export function makeAttributionContext<M extends AttributionMission, C extends AttributionCampaign>(
  board: { missions: M[]; campaigns: C[] },
  workLog: Map<string, string> = new Map(),
  windows: LedgerWindow[] = []
): AttributionContext<M, C> {
  const missions = [...board.missions].sort((a, b) =>
    a.campaign < b.campaign
      ? -1
      : a.campaign > b.campaign
        ? 1
        : a.missionNum - b.missionNum ||
          ((a.missionKey ?? "") < (b.missionKey ?? "")
            ? -1
            : (a.missionKey ?? "") > (b.missionKey ?? "")
              ? 1
              : 0)
  );
  const missionByTaskLabel = new Map<string, M | typeof AMBIGUOUS>();
  for (const m of missions) {
    for (const t of m.tasks) {
      if (!t.id) continue;
      const seen = missionByTaskLabel.get(t.id);
      missionByTaskLabel.set(t.id, seen === undefined || seen === m ? m : AMBIGUOUS);
    }
  }
  const campaigns = [...board.campaigns].sort((a, b) =>
    a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0
  );
  return { missions, campaigns, missionByTaskLabel, workLog, windows };
}

/**
 * True when `slug` stands in `branch` as a whole name part: bounded on each side by the start or end
 * of the branch, `/` or `-`. `demo` is in `feat/demo-m1-t1` but not in `feat/demolition-m1` or
 * `chore/redemo` (a plain substring match gave both to `demo`).
 */
export function slugInBranch(slug: string, branch: string): boolean {
  for (let at = branch.indexOf(slug); at !== -1; at = branch.indexOf(slug, at + 1)) {
    const before = at === 0 ? "" : branch[at - 1];
    const after = branch[at + slug.length] ?? "";
    if ((before === "" || before === "/" || before === "-") && (after === "" || after === "/" || after === "-")) return true;
  }
  return false;
}

export function resolveAttribution<M extends AttributionMission, C extends AttributionCampaign>(
  branch: string,
  sessionId: string,
  ctx: AttributionContext<M, C>
): AttributionTarget<M, C> {
  for (const m of ctx.missions) {
    if (m.declaredBranches.includes(branch)) return { kind: "mission", mission: m, step: 1 };
  }

  const top = ctx.campaigns
    .filter((c) => c.slug && slugInBranch(c.slug, branch))
    .sort(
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
  const logged = label ? ctx.missionByTaskLabel.get(label) : undefined;
  if (logged && logged !== AMBIGUOUS) return { kind: "mission", mission: logged, step: 4 };

  const declared = ctx.campaigns.find((c) => c.declaredBranches.includes(branch));
  if (declared) return { kind: "campaign", campaign: declared, step: 5 };
  if (top) return { kind: "campaign", campaign: top, step: 6 };
  return { kind: "unattributed", step: 7 };
}

/** One task transition from the work log, in file order. The log records no campaign or mission. */
export interface LoggedTask {
  sessionId: string;
  /** The task's label, e.g. `T2.1`. Labels repeat across campaigns. */
  task: string;
  branch: string | null;
}
interface OwnedTask {
  campaign: string;
  mission: string;
  number: string;
  branch: string | null;
}
/** Session id -> its logged tasks whose mission is known, in file order. */
export type LoggedTaskIndex = Map<string, OwnedTask[]>;

/**
 * Work out which mission each logged task belongs to: the mission of the line's branch's campaign that
 * has this task on the board, else the only mission on the board that has it. A line that stays
 * ambiguous, or names a task no mission has, is left out: it proves nothing about any mission.
 */
export function indexLoggedTasks<M extends AttributionMission, C extends AttributionCampaign>(
  entries: LoggedTask[],
  ctx: AttributionContext<M, C>
): LoggedTaskIndex {
  const byBranchOnly = { ...ctx, workLog: new Map<string, string>() };
  const index: LoggedTaskIndex = new Map();
  for (const e of entries) {
    const [, key, number] = /^T(\d+[a-z]?)\.(\d+)$/i.exec(e.task) ?? [];
    if (!key || !number) continue;
    const label = `T${key.toLowerCase()}.${number}`;
    const campaign = e.branch
      ? attributionLabels(resolveAttribution(e.branch, "", byBranchOnly)).campaign
      : null;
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

/**
 * The number of the task a segment of `mission` is credited to: the session's last logged task of that
 * mission, preferring one logged on the segment's own branch. Null when the session logged none there,
 * so work logged in other missions never moves this mission's rows.
 */
export function loggedTaskNumber(
  index: LoggedTaskIndex,
  segment: { sessionId: string; branch: string },
  mission: Pick<AttributionMission, "campaign" | "id">
): string | null {
  const own = (index.get(segment.sessionId) ?? []).filter(
    (t) => t.campaign === mission.campaign && t.mission === mission.id
  );
  return (own.filter((t) => t.branch === segment.branch).at(-1) ?? own.at(-1))?.number ?? null;
}

/** Stable board references for CLI consumers, including letter missions. */
export function attributionLabels(target: AttributionTarget): {
  kind: AttributionTarget["kind"];
  campaign: string | null;
  mission: string | null;
  step: number;
} {
  return {
    kind: target.kind,
    campaign:
      target.kind === "mission"
        ? target.mission.campaign
        : target.kind === "campaign"
          ? target.campaign.slug
          : null,
    mission: target.kind === "mission" ? target.mission.id : null,
    step: target.step
  };
}
export interface SegmentAttribution {
  kind: AttributionTarget["kind"];
  ref: string | null;
  step: number;
  started_at: string | null;
}
export function segmentAttribution(
  target: AttributionTarget,
  startedAt: string | null
): SegmentAttribution {
  const { kind, campaign, mission, step } = attributionLabels(target);
  const ref = target.kind === "mission"
    ? target.mission.tracker ?? `${campaign}/${mission}`
    : campaign;
  return { kind, ref, step, started_at: startedAt };
}

/** Existing Codex compatibility fallback: consult delivery windows only after step 7. */
export interface LedgerWindow {
  campaign: string;
  missionKey: string;
  start: string;
  end: string;
}
export interface AttributionSegment {
  branch: string;
  sessionId: string;
  source?: string;
  startedAt: string | null;
  endedAt: string | null;
}

/**
 * A plan id is `<campaign>/<rest>`, where the rest is `run-<k>`, `m<n>-run-<k>`, `m<n>` (n may carry a
 * letter, `m6b`), or a free name. `missionKey` is set only when the rest names exactly one mission
 * (`m1-m2` and `run-<k>` do not).
 */
function parsePlanId(plan: string): { campaign: string; missionKey: string | null } {
  const [campaign = "", rest = ""] = plan.split("/");
  return { campaign, missionKey: /^m(\d+[a-z]?)(?:-run-\d+)?$/i.exec(rest)?.[1]?.toLowerCase() ?? null };
}

export function loadLedgerWindows(projectDir: string): LedgerWindow[] {
  const dir = join(projectDir, ".agents", "telemetry", "delivery");
  const spans = new Map<
    string,
    { campaign: string; missionKey: string; start: string | null; end: string | null }
  >();
  if (!existsSync(dir)) return [];
  for (const file of readdirSync(dir)) {
    if (!/^events-.*\.jsonl$/.test(file)) continue;
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      let e: { plan?: string; at?: string; event?: string; level?: string; ref?: string } | null;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (!e?.plan || !e.at || !e.event) continue;
      const { campaign, missionKey: planned } = parsePlanId(e.plan);
      const key =
        e.level === "mission"
          ? (/^M(\d+[a-z]?)$/i.exec(e.ref ?? "")?.[1]?.toLowerCase() ?? planned)
          : e.level === "task"
            ? (/^T(\d+[a-z]?)\./i.exec(e.ref ?? "")?.[1]?.toLowerCase() ?? planned)
            : null;
      if (!key || e.event === "created" || e.event === "estimated") continue;
      const span = spans.get(`${campaign}/${key}`) ?? {
        campaign,
        missionKey: key,
        start: null,
        end: null
      };
      if (
        (e.event === "dispatched" || e.event === "first_commit") &&
        (!span.start || e.at < span.start)
      )
        span.start = e.at;
      if (!span.end || e.at > span.end) span.end = e.at;
      spans.set(`${campaign}/${key}`, span);
    }
  }
  return [...spans.values()].flatMap((s) =>
    s.start && s.end && s.end >= s.start ? [{ ...s, start: s.start, end: s.end }] : []
  );
}

export function resolveSegmentAttribution<
  M extends AttributionMission,
  C extends AttributionCampaign
>(segment: AttributionSegment, ctx: AttributionContext<M, C>): AttributionTarget<M, C> {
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
