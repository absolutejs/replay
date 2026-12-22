/**
 * `@absolutejs/replay/health` — the health checks of session replay's server
 * side, for `@absolutejs/health`. Each check is described, so a status page
 * can import it. All of them are for the team.
 *
 *   const checker = createHealthChecker({ checks: createReplayHealthChecks() });
 *
 * The server that keeps chunks wraps its store with `watchReplayStore` (each
 * call is recorded for `replay_storage`) and calls `recordReplayChunk(chunk)`
 * for each chunk it accepts, which counts what browsers say they dropped for
 * `replay_dropped`. Browsers can say anything, so that check only warns.
 * Messages name calls, outcome kinds and counts only: never a session, page
 * or recorded event.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  replayChunksSince,
  replayCounts,
  replayHealthEvents,
  type ReplayFailureKind,
  type ReplayHealthEvent,
  type ReplayHealthSeries,
} from "./healthLog";

export {
  clearReplayHealthLog,
  recordReplayChunk,
  recordReplayFailure,
  recordReplayProblem,
  recordReplaySuccess,
  REPLAY_FAILURE,
  replayFailure,
  replayFailureKind,
  watchReplayCalls,
  watchReplayStore,
  type ReplayFailureKind,
  type ReplayHealthEvent,
  type ReplayHealthSeries,
} from "./healthLog";

export type ReplayHealthCheckName = "replay_storage" | "replay_dropped";

export type ReplayHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Share of chunks browsers say they dropped (of at least 20) that warns.
   *  Default 0.1. */
  warnDroppedShare?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly ReplayHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<ReplayHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/replay";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;
/* Fewer chunks than this say too little about what browsers drop. */
const MANY_TO_JUDGE = 20;
const DEFAULT_WARN_DROPPED = 0.1;

/* Refused credentials or missing tables stop everything until fixed. */
const LASTING: readonly ReplayHealthEvent["kind"][] = ["credentials", "schema"];
const REASONS: Partial<Record<ReplayFailureKind, string>> = {
  busy: ": it is rate limiting or out of capacity",
  conflict: ": writes keep colliding",
  credentials: ": it refuses the app's credentials",
  down: ": it can't be reached",
  full: ": it is out of space",
  permission: ": it refuses the app's role",
  protocol: ": it answers in a way the app doesn't expect",
  readonly: ": it only accepts reads",
  rejected: ": it refuses the request",
  schema: ": its tables are missing or out of date",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly ReplayHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly ReplayHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createReplayHealthChecks = (options: ReplayHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;
  const warnDropped = options.warnDroppedShare ?? DEFAULT_WARN_DROPPED;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: ReplayHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: ReplayHealthSeries,
    words: { failed: string; working: string },
    settings: { quiet?: ReplayFailureKind; share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = replayHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = replayCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  add(
    "replay_storage",
    {
      summary:
        "The store that keeps replay chunks fails, so sessions aren't recorded or can't be played back. Refused credentials and missing tables fail at once.",
      title: "Replay storage",
    },
    () =>
      judge("store", {
        failed: "The replay store failed",
        working: "The replay store answers",
      }),
  );

  add(
    "replay_dropped",
    {
      summary:
        "Browsers threw away replay chunks they couldn't upload, so some replays have gaps. Warns only, since browsers can say anything.",
      title: "Replays from browsers",
    },
    () => {
      const { arrived, dropped } = replayChunksSince(now() - windowMs);
      const share = dropped / Math.max(1, arrived + dropped);
      const observed = { arrived, dropped, windowMs };
      return arrived + dropped >= MANY_TO_JUDGE && share >= warnDropped
        ? verdict(
            "warn",
            `Browsers dropped ${plural(dropped, "chunk", "chunks")} they couldn't upload ${inWindow} (${Math.round(share * 100)}%)`,
            observed,
          )
        : verdict(
            "pass",
            dropped === 0
              ? "Browsers deliver their replays"
              : `Browsers dropped ${plural(dropped, "chunk", "chunks")} ${inWindow}`,
            observed,
          );
    },
  );

  return checks;
};
