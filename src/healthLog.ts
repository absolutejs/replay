// What replay saw while the app ran, for the checks in
// `@absolutejs/replay/health`: calls to the store that keeps chunks, and what
// arrived from browsers (chunks, and chunks they said they dropped).
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. Only call names, outcome kinds
// and counts are kept: never a session, page, or recorded event.

export type ReplayHealthSeries = "store";

export type ReplayFailureKind =
  | "busy"
  | "configuration"
  | "conflict"
  | "credentials"
  | "down"
  | "error"
  | "full"
  | "permission"
  | "protocol"
  | "readonly"
  | "rejected"
  | "schema"
  | "timeout";

export type ReplayHealthEvent = {
  at: number;
  key: string;
  kind: ReplayFailureKind | "success";
  ok: boolean;
};

export type ReplayHealthCounts = { failed: number; ok: number };

type ReplayHealthLog = {
  counts: Map<string, Map<number, ReplayHealthCounts>>;
  lastSuccess: Map<string, number>;
  series: Map<ReplayHealthSeries, ReplayHealthEvent[]>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const MAX_KEYS = 1_000;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/replay/health-log");

const isLog = (value: unknown): value is ReplayHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "lastSuccess") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: ReplayHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    series: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);
  return fresh;
};

const log = sharedLog();

const capped = <Key>(entries: {
  size: number;
  delete: (key: Key) => boolean;
  keys: () => Iterable<Key>;
}) => {
  for (const key of entries.keys()) {
    if (entries.size <= MAX_KEYS) return;
    entries.delete(key);
  }
};

const count = (
  name: string,
  added: Partial<ReplayHealthCounts>,
  when: number,
) => {
  let minutes = log.counts.get(name);
  if (!minutes) {
    minutes = new Map();
    log.counts.set(name, minutes);
    capped(log.counts);
  }
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (series: ReplayHealthSeries, event: ReplayHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordReplaySuccess = (
  series: ReplayHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  capped(log.lastSuccess);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordReplayProblem = (
  series: ReplayHealthSeries,
  key: string,
  kind: ReplayFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
const causesOf = (error: unknown) => {
  const chain: unknown[] = [];
  for (
    let link = error;
    link instanceof Object &&
    chain.length < MAX_CAUSES &&
    !chain.includes(link);
    link = read(link, "cause")
  ) {
    chain.push(link);
    // fetch reports a host with several addresses as an AggregateError whose
    // reasons are in `errors`, not `cause`.
    const errors = read(link, "errors");
    if (Array.isArray(errors))
      for (const each of errors.slice(0, MAX_CAUSES))
        if (each instanceof Object && !chain.includes(each)) chain.push(each);
  }
  return chain;
};

const statusOf = (error: unknown) => {
  for (const name of ["status", "statusCode", "httpStatus"]) {
    const value = Number(read(error, name));
    if (Number.isInteger(value) && value >= 100 && value < 600) return value;
  }
  // The AWS SDK keeps it in $metadata.
  for (const nested of [
    read(read(error, "response"), "status"),
    read(read(error, "$metadata"), "httpStatusCode"),
  ]) {
    const value = Number(nested);
    if (Number.isInteger(value) && value >= 100 && value < 600) return value;
  }
  return Number.NaN;
};

/* Postgres reports a five-character SQLSTATE: in `code` (node-postgres,
 * postgres.js) or `errno` (Bun's SQL). */
const sqlStateOf = (error: unknown) =>
  [read(error, "code"), read(error, "errno")].find(
    (value): value is string =>
      typeof value === "string" && /^[0-9A-Z]{5}$/u.test(value),
  );

const SQL_STATES: ReadonlyArray<[RegExp, ReplayFailureKind]> = [
  [/^28P01$|^28000$/u, "credentials"],
  [/^42P01$|^42703$|^42883$/u, "schema"],
  [/^42501$/u, "permission"],
  [/^25006$/u, "readonly"],
  [/^57014$/u, "timeout"],
  [/^53100$/u, "full"],
  [/^53/u, "busy"],
  [/^08|^57P0[123]$/u, "down"],
  [/^40001$|^40P01$/u, "conflict"],
];

const FAILURE_KINDS: ReadonlySet<string> = new Set<ReplayFailureKind>([
  "busy",
  "configuration",
  "conflict",
  "credentials",
  "down",
  "error",
  "full",
  "permission",
  "protocol",
  "readonly",
  "rejected",
  "schema",
  "timeout",
]);

/** The property an adapter sets on an error (or its cause) to say what kind of
 *  failure it is, when only the adapter knows. */
export const REPLAY_FAILURE = "replayFailure";

/**
 * An error that says its kind, for an adapter to throw (or pass as `cause`).
 * Only the name and the kind are read; the message never reaches the log.
 */
export const replayFailure = (
  kind: ReplayFailureKind,
  message = "Replay failed",
  options: { cause?: unknown; name?: string } = {},
): Error & { replayFailure: ReplayFailureKind } => {
  const error = new Error(
    message,
    options.cause === undefined ? undefined : { cause: options.cause },
  );
  if (options.name) error.name = options.name;
  return Object.assign(error, { replayFailure: kind });
};

/* Redis answers with an error word first: NOAUTH, READONLY, OOM... */
const REDIS: ReadonlyArray<[RegExp, ReplayFailureKind]> = [
  [/^(?:NOAUTH|WRONGPASS)\b/u, "credentials"],
  [/^NOPERM\b/u, "permission"],
  [/^READONLY\b/u, "readonly"],
  [/^OOM\b/u, "full"],
  [/^(?:LOADING|BUSY|TRYAGAIN|MASTERDOWN|CLUSTERDOWN)\b/u, "busy"],
];

/* A filesystem store's errno codes, and S3's error names (the AWS SDK puts
 * them in `name` and `Code`). */
const CODES: Readonly<Record<string, ReplayFailureKind>> = {
  AccessDenied: "permission",
  CredentialsProviderError: "credentials",
  EACCES: "permission",
  EBUSY: "busy",
  EDQUOT: "full",
  EMFILE: "busy",
  ENFILE: "busy",
  ENOSPC: "full",
  EPERM: "permission",
  EROFS: "readonly",
  ExpiredToken: "credentials",
  InvalidAccessKeyId: "credentials",
  InvalidToken: "credentials",
  NoSuchBucket: "configuration",
  SignatureDoesNotMatch: "credentials",
  SlowDown: "busy",
  ThrottlingException: "busy",
};

const kindOf = (error: unknown): ReplayFailureKind => {
  const hinted = read(error, REPLAY_FAILURE);
  if (typeof hinted === "string" && FAILURE_KINDS.has(hinted))
    return hinted as ReplayFailureKind;
  const state = sqlStateOf(error);
  const known = state && SQL_STATES.find(([pattern]) => pattern.test(state));
  if (known) return known[1];
  for (const name of ["code", "errno", "name", "Code"]) {
    const value = read(error, name);
    if (typeof value === "string" && Object.hasOwn(CODES, value))
      return CODES[value] ?? "error";
  }
  const message = read(error, "message");
  const redis =
    typeof message === "string" &&
    REDIS.find(([pattern]) => pattern.test(message));
  if (redis) return redis[1];
  const text = [
    read(error, "name"),
    read(error, "code"),
    read(error, "errno"),
    read(error, "message"),
  ]
    .filter((part) => typeof part === "string")
    .join(" ");
  const status = statusOf(error);
  if (
    /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text) ||
    status === 408 ||
    status === 504
  )
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|unable to connect|Connection terminated|connection closed/iu.test(
      text,
    )
  )
    return "down";
  if (
    status === 401 ||
    status === 403 ||
    /unauthori[sz]ed|forbidden|invalid api key|password authentication failed/iu.test(
      text,
    )
  )
    return "credentials";
  if (status === 429) return "busy";
  if (status >= 400 && status < 500) return "rejected";
  return "error";
};

/** The first cause that says more than "it failed". */
export const replayFailureKind = (error: unknown): ReplayFailureKind =>
  causesOf(error)
    .map(kindOf)
    .find((kind) => kind !== "error") ?? "error";

export const recordReplayFailure = (
  series: ReplayHealthSeries,
  key: string,
  error: unknown,
) => recordReplayProblem(series, key, replayFailureKind(error));

export const replayCounts = (
  series: ReplayHealthSeries,
  key: string,
  since: number,
) => {
  return countsSince(`${series}:${key}`, since);
};

export const replayHealthEvents = (series: ReplayHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;
  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

const ARRIVED = "chunks:arrived";
const DROPPED = "chunks:dropped";
/* A browser can say anything; one chunk can't claim more than this. */
const MAX_DROPPED_PER_CHUNK = 10_000;

/**
 * A chunk that arrived from a browser, recorded once it is accepted: counts
 * it, and the chunks the browser said it dropped before it. Pass the chunk,
 * or just its `dropped`.
 */
export const recordReplayChunk = (
  chunk: { dropped?: unknown } = {},
  when = Date.now(),
) => {
  const said = Number(chunk.dropped ?? 0);
  const dropped = Number.isInteger(said)
    ? Math.min(Math.max(0, said), MAX_DROPPED_PER_CHUNK)
    : 0;
  count(ARRIVED, { ok: 1 }, when);
  if (dropped > 0) count(DROPPED, { failed: dropped }, when);
};

const countsSince = (name: string, since: number) => {
  const total: ReplayHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(name) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }
  return total;
};

/** Chunks that arrived, and chunks browsers said they dropped, since then. */
export const replayChunksSince = (since: number) => ({
  arrived: countsSince(ARRIVED, since).ok,
  dropped: countsSince(DROPPED, since).failed,
});

/** Forget everything recorded, for tests. */
export const clearReplayHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.series.clear();
};

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value instanceof Object && typeof Reflect.get(value, "then") === "function";

type WatchOptions = {
  /** Methods to leave unrecorded. */
  readonly skip?: ReadonlySet<string>;
  /** Only record methods this accepts. */
  readonly only?: (method: string) => boolean;
  /** Called after a recorded method succeeds. */
  readonly onSuccess?: (method: string) => void;
};

/**
 * Record method calls on a dependency in a series, keyed by the method.
 * Methods run on the object itself; wrapping twice for the same series
 * records once.
 */
export const watchReplayCalls = <Target extends object>(
  series: ReplayHealthSeries,
  target: Target,
  options: WatchOptions = {},
): Target => {
  const marker = Symbol.for(`@absolutejs/replay/watched/${series}`);
  if (Reflect.get(target, marker) === true) return target;
  /* The proxy stands on an empty object that inherits from the dependency,
   * not on the dependency itself: a frozen store's methods are
   * non-configurable, and a proxy must return those exactly as they are. */
  const stand: Target = Object.create(target);
  return new Proxy(stand, {
    get: (_stand, property) => {
      const object = target;
      if (property === marker) return true;
      const value: unknown = Reflect.get(object, property, object);
      if (
        typeof value !== "function" ||
        typeof property !== "string" ||
        options.skip?.has(property) ||
        (options.only !== undefined && !options.only(property))
      )
        return typeof value === "function" ? value.bind(object) : value;
      return (...args: unknown[]) => {
        let result: unknown;
        try {
          result = Reflect.apply(value, object, args);
        } catch (error) {
          recordReplayFailure(series, property, error);
          throw error;
        }
        if (!isThenable(result)) return result;
        return Promise.resolve(result).then(
          (resolved) => {
            recordReplaySuccess(series, property);
            options.onSuccess?.(property);
            return resolved;
          },
          (error: unknown) => {
            recordReplayFailure(series, property, error);
            throw error;
          },
        );
      };
    },
  });
};

/** The store that keeps chunks, with each call recorded for `replay_storage`. */
export const watchReplayStore = <Store extends object>(store: Store): Store =>
  watchReplayCalls("store", store);
