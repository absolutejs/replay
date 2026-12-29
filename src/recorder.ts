/**
 * @absolutejs/replay — session replay for the AbsoluteJS observability stack.
 *
 * DOM recording genuinely needs a heavy, hard-to-replicate engine, so the
 * recorder wraps **@rrweb/record**, lazy-loaded (and fully injectable), so the
 * engine is only pulled when recording starts and stays separate from rrweb's
 * optional playback path.
 *   - it's plain TS, NOT Effect — like @absolutejs/beacon, it's browser-first
 *     where bytes are the cost; the server-side rigor lives in the ingest /
 *     storage layers.
 *
 * Pipeline: rrweb emits events → buffered → chunked (by size/interval) →
 * uploaded via a pluggable `upload` transport (wire `@absolutejs/blob`). A
 * `replayId` is exposed synchronously so `@absolutejs/beacon`'s `getReplayId`
 * seam can stamp every error with the session — cross-linking an issue to its
 * exact DOM replay. Playback re-assembles chunks and feeds rrweb's `Replayer`.
 *
 * PRIVACY: inputs are masked by default (`maskAllInputs: true`). Recording user
 * sessions is a real liability surface — keep masking on, add `blockClass` /
 * `blockSelector` / `maskTextClass` to sensitive nodes, and use `maskAllText`
 * for high-sensitivity apps.
 */

// =============================================================================
// rrweb structural types — declared locally so rrweb stays an optional peer
// (no hard type dependency on the public surface).
// =============================================================================

/** An rrweb event. Opaque to us — we only buffer/transport/replay it. */
export type ReplayEvent = {
  type: number;
  timestamp: number;
  data: unknown;
};

export type RecordConfig = {
  emit: (event: ReplayEvent) => void;
  maskAllInputs?: boolean;
  maskTextSelector?: string;
  blockClass?: string;
  blockSelector?: string;
  maskTextClass?: string;
  recordCanvas?: boolean;
  /** Take a fresh FullSnapshot at least this often (ms). Keeps a recent
   *  restore point in any bounded buffer so a tail that no longer contains
   *  the session's first snapshot is still self-contained. */
  checkoutEveryNms?: number;
};

/** rrweb's `record` — returns a stop handler. */
export type RrwebRecord = (config: RecordConfig) => (() => void) | undefined;

export type RrwebReplayerInstance = {
  play: (timeOffset?: number) => void;
  pause: () => void;
  destroy?: () => void;
};

/** rrweb's `Replayer` constructor. */
export type RrwebReplayerConstructor = new (
  events: ReplayEvent[],
  config?: { root?: Element; speed?: number },
) => RrwebReplayerInstance;

// =============================================================================
// Replay format
// =============================================================================

/** A contiguous slice of a session's events — the unit uploaded to storage. */
export type ReplayChunk = {
  replayId: string;
  project: string;
  /** Monotonic chunk index within the session (0-based). */
  seq: number;
  /** First event timestamp in this chunk. */
  from: number;
  /** Last event timestamp in this chunk. */
  to: number;
  events: ReplayEvent[];
  /** Chunks this recorder threw away before this one because their uploads
   *  kept failing (`maxPendingChunks`), so the server knows a gap is the
   *  browser's and not its own. Absent when nothing was dropped. */
  dropped?: number;
};

/** Session-level metadata — pair with the chunk keys to locate a replay. */
export type ReplayManifest = {
  replayId: string;
  project: string;
  startedAt: number;
  release?: string;
  environment?: string;
  chunkCount: number;
  durationMs: number;
};

// =============================================================================
// Helpers
// =============================================================================

const newId = (): string => {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

const loadRrwebRecord = async (): Promise<RrwebRecord> => {
  try {
    const mod = await import("./rrwebRecord");
    return mod.record as unknown as RrwebRecord;
  } catch (cause) {
    throw new Error(
      "[replay] rrweb is not installed. Run `bun add rrweb`, or pass `record` to createRecorder.",
      { cause },
    );
  }
};

// =============================================================================
// Recorder
// =============================================================================

/** Persist one chunk — wire `@absolutejs/blob` (or any object store) here. */
export type ChunkUpload = (chunk: ReplayChunk) => void | Promise<void>;

export type RecorderOptions = {
  project: string;
  /** Called for each chunk as it's flushed. A chunk whose upload rejects
   *  stays queued and is retried with backoff; storage is
   *  idempotent on (replayId, seq), so a retry of a chunk that was in fact
   *  stored is skipped. */
  upload: ChunkUpload;
  /** Failed chunks kept for retry; past this the oldest is dropped.
   *  Default 20. */
  maxPendingChunks?: number;
  /** Override the generated session id. */
  replayId?: string;
  release?: string;
  environment?: string;
  /** Flush a chunk at least this often (ms). Default 5000. */
  chunkIntervalMs?: number;
  /** Flush once this many events buffer. Default 200. */
  chunkMaxEvents?: number;
  /** Resume a prior session: start chunk `seq` here instead of 0, so a new
   *  page load's chunks don't collide with the previous load's (storage is
   *  idempotent on (replayId, seq) and would silently drop the duplicates).
   *  Default 0. */
  seqStart?: number;
  /** Mask all input values (privacy). Default **true**. */
  maskAllInputs?: boolean;
  /** Mask all text content (high-sensitivity). Default false. */
  maskAllText?: boolean;
  /** CSS class whose subtrees are not recorded. Default `'rr-block'`. */
  blockClass?: string;
  /** CSS selector whose matching subtrees are not recorded. Use this for DOM
   *  owned by browser extensions or embedded third-party widgets. */
  blockSelector?: string;
  /** CSS class whose text is masked. Default `'rr-mask'`. */
  maskTextClass?: string;
  /** Record `<canvas>` (heavier). Default false. */
  recordCanvas?: boolean;
  /** Take a fresh FullSnapshot at least this often (ms). Essential for the
   *  bounded-ring controller: without periodic checkouts the only FullSnapshot
   *  is at session start, so once the ring evicts it the persisted tail begins
   *  mid-stream and the player throws "Node with id 'N' not found". Default
   *  60000 (every 60s). Set 0 to disable. */
  checkoutEveryNms?: number;
  /** Inject rrweb's `record` (default: lazy-imported). */
  record?: RrwebRecord;
  /** Override `Date.now()` for tests. */
  clock?: () => number;
  /** Hook for upload / recorder failures (best-effort; never throws to the app). */
  onError?: (error: unknown) => void;
  /** Observe startup phases without retaining DOM content. Hook failures are isolated. */
  onStartupTiming?: (timing: RecorderStartupTiming) => void;
};

/** Bounded startup timings; durations are wall time, not exclusive CPU time. */
export type RecorderStartupTiming = {
  phase: "module-load" | "record-call" | "first-snapshot";
  startedAt: number;
  durationMs: number;
  outcome: "completed" | "failed";
};

export type Recorder = {
  /** The session id — feed to `@absolutejs/beacon`'s `getReplayId`. */
  replayId: string;
  /** Current session metadata snapshot. */
  manifest: () => ReplayManifest;
  /** Force-flush the buffered events as a chunk now. */
  flush: () => Promise<void>;
  /** Stop recording and flush the final chunk. */
  stop: () => Promise<void>;
};

/* The longest wait between retries of a failed chunk upload. */
const RETRY_MAX_MS = 60_000;

export const createRecorder = (options: RecorderOptions): Recorder => {
  const replayId = options.replayId ?? newId();
  const clock = options.clock ?? Date.now;
  const startedAt = clock();

  const baseManifest = (
    chunkCount: number,
    durationMs: number,
  ): ReplayManifest => ({
    chunkCount,
    durationMs,
    project: options.project,
    replayId,
    startedAt,
    ...(options.release !== undefined ? { release: options.release } : {}),
    ...(options.environment !== undefined
      ? { environment: options.environment }
      : {}),
  });

  // SSR / non-DOM: a valid recorder handle that records nothing.
  if (typeof window === "undefined") {
    return {
      flush: async () => {},
      manifest: () => baseManifest(0, 0),
      replayId,
      stop: async () => {},
    };
  }

  const chunkMaxEvents = options.chunkMaxEvents ?? 200;
  const chunkIntervalMs = options.chunkIntervalMs ?? 5000;
  const checkoutEveryNms = options.checkoutEveryNms ?? 60_000;
  const onError = (error: unknown) => {
    try {
      void Promise.resolve(options.onError?.(error)).catch(() => {});
    } catch {
      // An observer failure must not interrupt retry or teardown.
    }
  };
  const maxPendingChunks = Math.max(1, options.maxPendingChunks ?? 20);

  let buffer: ReplayEvent[] = [];
  let seq = options.seqStart ?? 0;
  let chunkCount = 0;
  let lastTimestamp = startedAt;
  let stopFn: (() => void) | undefined;
  let stopped = false;
  let recordStartedAt: number | undefined;
  let firstSnapshotObserved = false;
  const timing = (
    phase: RecorderStartupTiming["phase"],
    startedAt: number,
    outcome: RecorderStartupTiming["outcome"] = "completed",
  ) => {
    try {
      options.onStartupTiming?.({
        phase,
        startedAt,
        durationMs: Math.max(0, performance.now() - startedAt),
        outcome,
      });
    } catch {
      // Observability must not prevent recording or surface an unhandled rejection.
    }
  };

  /* Chunks whose upload failed, by seq, retried after a backoff. Storage is
   * keyed by (replayId, seq), so order on the wire doesn't matter. */
  const retry: ReplayChunk[] = [];
  // Dropped chunks not yet reported; the next new chunk carries the count.
  let unreportedDropped = 0;
  let failures = 0;
  let retryAt = 0;
  let retrying = false;
  const upload = async (chunk: ReplayChunk): Promise<boolean> => {
    try {
      await options.upload(chunk);
    } catch (error) {
      onError(error);
      failures += 1;
      retryAt =
        clock() + Math.min(chunkIntervalMs * 2 ** (failures - 1), RETRY_MAX_MS);
      retry.push(chunk);
      retry.sort((left, right) => left.seq - right.seq);
      if (retry.length > maxPendingChunks) {
        const lost = retry.shift();
        // A dropped chunk takes the count it carried with it.
        if (lost) unreportedDropped += 1 + (lost.dropped ?? 0);
      }
      return false;
    }
    failures = 0;
    return true;
  };
  const retryFailed = async (force: boolean): Promise<void> => {
    if (retrying || retry.length === 0 || (!force && clock() < retryAt)) return;
    retrying = true;
    try {
      while (retry.length > 0) {
        const chunk = retry.shift()!;
        if (!(await upload(chunk))) break;
      }
    } finally {
      retrying = false;
    }
  };

  const seal = async (force: boolean): Promise<void> => {
    if (buffer.length === 0) {
      await retryFailed(force);
      return;
    }
    const events = buffer;
    buffer = [];
    const chunk: ReplayChunk = {
      events,
      from: events[0]!.timestamp,
      project: options.project,
      replayId,
      seq: seq++,
      to: events[events.length - 1]!.timestamp,
      ...(unreportedDropped > 0 ? { dropped: unreportedDropped } : {}),
    };
    unreportedDropped = 0;
    chunkCount += 1;
    if (await upload(chunk)) await retryFailed(force);
  };

  const active = new Set<Promise<void>>();
  const flush = (force = false) => {
    const task = seal(force);
    active.add(task);
    const done = () => active.delete(task);
    void task.then(done, done);
    return task;
  };
  let stopping: Promise<void> | undefined;
  const emit = (event: ReplayEvent): void => {
    if (stopped) return;
    if (
      event.type === 2 &&
      !firstSnapshotObserved &&
      recordStartedAt !== undefined
    ) {
      firstSnapshotObserved = true;
      timing("first-snapshot", recordStartedAt);
    }
    buffer.push(event);
    lastTimestamp = event.timestamp;
    if (buffer.length >= chunkMaxEvents) void flush();
  };

  const config: RecordConfig = {
    blockClass: options.blockClass ?? "rr-block",
    emit,
    maskAllInputs: options.maskAllInputs ?? true,
    maskTextClass: options.maskTextClass ?? "rr-mask",
    ...(options.blockSelector !== undefined
      ? { blockSelector: options.blockSelector }
      : {}),
    ...(checkoutEveryNms > 0 ? { checkoutEveryNms } : {}),
    ...(options.maskAllText === true ? { maskTextSelector: "*" } : {}),
    ...(options.recordCanvas === true ? { recordCanvas: true } : {}),
  };

  const start = (record: RrwebRecord): void => {
    if (stopped) return;
    recordStartedAt = performance.now();
    try {
      stopFn = record(config) ?? undefined;
      timing("record-call", recordStartedAt);
    } catch (error) {
      timing("record-call", recordStartedAt, "failed");
      onError(error);
    }
  };

  if (options.record !== undefined) start(options.record);
  else {
    const loadStartedAt = performance.now();
    loadRrwebRecord()
      .then((record) => {
        if (stopped) return;
        timing("module-load", loadStartedAt);
        start(record);
      })
      .catch((error) => {
        if (stopped) return;
        timing("module-load", loadStartedAt, "failed");
        onError(error);
      });
  }

  const timer = setInterval(() => {
    void flush();
  }, chunkIntervalMs);
  (timer as { unref?: () => void }).unref?.();

  return {
    flush: () => flush(true),
    manifest: () =>
      baseManifest(chunkCount, Math.max(0, lastTimestamp - startedAt)),
    replayId,
    stop: () => {
      if (stopping) return stopping;
      stopped = true;
      clearInterval(timer);
      stopping = Promise.resolve().then(async () => {
        await Promise.all(active);
        await flush(true);
      });
      try {
        stopFn?.();
      } catch (error) {
        onError(error);
      }
      return stopping;
    },
  };
};

// =============================================================================
// Controller — production "batteries" over createRecorder.
//
// createRecorder gives you raw chunks; deciding WHEN and HOW to ship them is the
// part every app otherwise re-derives (and gets wrong). The controller keeps a
// bounded ring of recent chunks (nothing stored server-side by default) and
// uploads the tail only when it matters — a bug report (`flush`), an auto-error
// (`flushThrottled`), or the page unloading (`flushOnUnload`). Uploads are
// gzipped and size-batched so no POST can exceed a gateway body cap no matter
// how large the session (rrweb JSON compresses ~10:1). The unload path uses
// `keepalive` so the final moments survive the tab closing, and only fires for
// sessions that already mattered — so nothing orphaned is ever stored.
//
// Wire contract: POST `{ chunks: WireChunk[]; manifest: ReplayManifest }` to
// your `endpoint`; the gzip path sets `content-encoding: gzip` (decompress
// before validating). Pairs with @absolutejs/errors' ingest + the typed
// ReplayChunk/ReplayManifest shapes above.
// =============================================================================

/** The per-chunk wire shape (the manifest carries replayId/project). */
export type WireChunk = Pick<
  ReplayChunk,
  "dropped" | "events" | "from" | "seq" | "to"
>;

type EncodedBody = { body: BodyInit; gzip: boolean };
export type ReplayFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export type ReplayControllerOptions = {
  /** Ingest route accepting `{ chunks: WireChunk[]; manifest: ReplayManifest }`. */
  endpoint: string;
  project: string;
  release?: string;
  environment?: string;
  /** Chunks of context to retain (~10 min @ 5s/chunk). Default 120. */
  maxRingChunks?: number;
  /** Min ms between throttled auto-error flushes. Default 30000. */
  flushThrottleMs?: number;
  /** Max uncompressed bytes per upload batch. Default 700000. */
  maxBatchBytes?: number;
  /** Max bytes for the keepalive unload tail (stay under the ~64KB cap). Default 55000. */
  maxTailBytes?: number;
  /** Treat HTTP 202 as final only when the endpoint guarantees durable queueing.
   * By default a 202 keeps the batch in the ring for the next flush. */
  acknowledgeAccepted?: boolean;
  /** Maximum replay batches uploaded at once. Default 2. */
  maxUploadConcurrency?: number;
  /** Deadline for each replay batch attempt. Default 10000ms. */
  uploadTimeoutMs?: number;
  /** sessionStorage key under which to persist `{ replayId, nextSeq }` so a
   *  full page reload RESUMES the same replay session (same id, continuing seq)
   *  instead of orphaning the prior recording and minting a fresh one. Matters
   *  whenever the app can reload mid-session (e.g. a stale-chunk auto-reload).
   *  Off by default; SSR-safe (no-op without `window`). */
  persistSessionKey?: string;
  /** Masking / record-injection / cadence forwarded to the recorder. */
  recorder?: Omit<
    RecorderOptions,
    "project" | "upload" | "replayId" | "release" | "environment"
  >;
  /** Override fetch (tests / proxies). Default global fetch. */
  fetch?: ReplayFetch;
};

export type ReplayController = {
  /** The session id — feed to `@absolutejs/beacon`'s `getReplayId`. */
  getReplayId: () => string;
  /** Persist the full ring now (a bug report). Returns the replayId. */
  flush: () => Promise<string | null>;
  /** Persist the ring, but at most once per `flushThrottleMs` (auto-errors). */
  flushThrottled: () => void;
  /** Keepalive tail-flush on `pagehide` — no-op unless the session mattered. */
  flushOnUnload: () => void;
  /** Stop recording and flush the final chunk. */
  stop: () => Promise<void>;
};

const RING_CHUNKS_DEFAULT = 120;
const FLUSH_THROTTLE_DEFAULT_MS = 30_000;
const BATCH_BYTES_DEFAULT = 700_000;
const TAIL_BYTES_DEFAULT = 55_000;
const UPLOAD_CONCURRENCY_DEFAULT = 2;
const UPLOAD_TIMEOUT_DEFAULT_MS = 10_000;
// Backoff schedule for a failed upload batch (ms before each attempt). Covers
// transient 5xx / network blips without hammering; a hard outage still gives up
// after the last attempt (the next signal flush retries the whole ring).
const UPLOAD_BACKOFFS_MS = [0, 500, 2_000];

type PersistedSession = { replayId: string; nextSeq: number };

const readPersistedSession = (key: string): PersistedSession | null => {
  try {
    const raw = window.sessionStorage.getItem(key);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as PersistedSession).replayId === "string" &&
      typeof (parsed as PersistedSession).nextSeq === "number"
    ) {
      return parsed as PersistedSession;
    }
  } catch {
    // Corrupt/blocked storage → start a fresh session rather than throw.
  }

  return null;
};

const writePersistedSession = (key: string, value: PersistedSession): void => {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode / quota — continuity is best-effort, never fatal.
  }
};

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// gzip a JSON string when supported (Response(json).body avoids needing a Blob);
// fall back to plain text where CompressionStream / a body stream is absent.
const encodeBody = async (json: string): Promise<EncodedBody> => {
  const plain: EncodedBody = { body: json, gzip: false };
  if (typeof CompressionStream === "undefined") return plain;
  const stream = new Response(json).body;
  if (stream === null) return plain;
  try {
    const compressed = await new Response(
      stream.pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer();
    return { body: compressed, gzip: true };
  } catch {
    return plain;
  }
};

const toWire = (chunk: ReplayChunk): WireChunk => ({
  events: chunk.events,
  from: chunk.from,
  seq: chunk.seq,
  to: chunk.to,
  ...(chunk.dropped === undefined ? {} : { dropped: chunk.dropped }),
});

// Group chunks into size-bounded batches so no single POST exceeds a gateway
// cap (ingest must be idempotent on (replayId, seq), which storeReplay is).
const batchByBytes = (chunks: WireChunk[], maxBytes: number): WireChunk[][] => {
  const batches: WireChunk[][] = [];
  let current: WireChunk[] = [];
  let bytes = 0;
  const flush = (): void => {
    if (current.length > 0) batches.push(current);
    current = [];
    bytes = 0;
  };
  for (const chunk of chunks) {
    const size = JSON.stringify(chunk).length;
    if (current.length > 0 && bytes + size > maxBytes) flush();
    current.push(chunk);
    bytes += size;
  }
  flush();
  return batches;
};

const mapConcurrent = async <Input, Output>(
  inputs: Input[],
  concurrency: number,
  run: (input: Input) => Promise<Output>,
): Promise<Output[]> => {
  const results = new Array<Output>(inputs.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < inputs.length) {
      const index = nextIndex;
      nextIndex += 1;
      const input = inputs[index];
      if (input !== undefined) results[index] = await run(input);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(Math.max(1, concurrency), inputs.length) },
      worker,
    ),
  );

  return results;
};

export const createReplayController = (
  options: ReplayControllerOptions,
): ReplayController => {
  const maxRing = options.maxRingChunks ?? RING_CHUNKS_DEFAULT;
  if (!Number.isSafeInteger(maxRing) || maxRing < 1)
    throw new RangeError("maxRingChunks must be a positive integer");
  const throttleMs = options.flushThrottleMs ?? FLUSH_THROTTLE_DEFAULT_MS;
  const maxBatchBytes = options.maxBatchBytes ?? BATCH_BYTES_DEFAULT;
  const maxTailBytes = options.maxTailBytes ?? TAIL_BYTES_DEFAULT;
  const maxUploadConcurrency =
    options.maxUploadConcurrency ?? UPLOAD_CONCURRENCY_DEFAULT;
  const uploadTimeoutMs = options.uploadTimeoutMs ?? UPLOAD_TIMEOUT_DEFAULT_MS;
  const doFetch = options.fetch ?? globalThis.fetch;

  const ring: ReplayChunk[] = [];
  type Capture = { through: number; manifest: ReplayManifest };
  let lastFlush = -Infinity;
  let stopped = false;
  let activeThrough = -1;
  let queued: Capture | undefined;
  let trailing: Capture | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const encoder = new TextEncoder();
  let activeFlush: Promise<void> | null = null;
  // True once a report/error/unload made this session worth keeping.
  let sessionMatters = false;

  // Resume the prior session across a full reload when asked: reuse the same
  // replayId and continue the chunk seq so the new page's chunks append to the
  // existing recording instead of orphaning it under a fresh id.
  const persistKey = options.persistSessionKey;
  const resumed =
    persistKey !== undefined && typeof window !== "undefined"
      ? readPersistedSession(persistKey)
      : null;

  // The ring is a rolling window, so evicting context nobody asked for loses
  // nothing. A chunk a flush asked to send that is evicted before it got
  // through is lost: the next chunk recorded says so.
  let requestedThrough = -1;
  let unreportedDropped = 0;
  const recorder = createRecorder({
    project: options.project,
    upload: (chunk) => {
      if (unreportedDropped > 0) {
        chunk.dropped = (chunk.dropped ?? 0) + unreportedDropped;
        unreportedDropped = 0;
      }
      ring.push(chunk);
      while (ring.length > maxRing) {
        const evicted = ring.shift();
        if (!evicted) break;
        unreportedDropped +=
          (evicted.dropped ?? 0) + (evicted.seq <= requestedThrough ? 1 : 0);
      }
      if (persistKey !== undefined && typeof window !== "undefined") {
        writePersistedSession(persistKey, {
          nextSeq: chunk.seq + 1,
          replayId: chunk.replayId,
        });
      }
    },
    ...(resumed !== null ? { replayId: resumed.replayId } : {}),
    ...(resumed !== null ? { seqStart: resumed.nextSeq } : {}),
    ...(options.release !== undefined ? { release: options.release } : {}),
    ...(options.environment !== undefined
      ? { environment: options.environment }
      : {}),
    ...(options.recorder ?? {}),
  });

  const postBatch = async (
    batch: WireChunk[],
    manifest: ReplayManifest,
  ): Promise<void> => {
    const { body, gzip } = await encodeBody(
      JSON.stringify({ chunks: batch, manifest }),
    );
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (gzip) headers["content-encoding"] = "gzip";
    // Retry transient failures (network blip / 5xx) with backoff before giving
    // up, so a momentary hiccup doesn't silently drop a session segment.
    let lastError: unknown = null;
    for (let attempt = 0; attempt < UPLOAD_BACKOFFS_MS.length; attempt += 1) {
      const backoff = UPLOAD_BACKOFFS_MS[attempt] ?? 0;
      if (backoff > 0) await delay(backoff);
      if (stopped) return;
      try {
        const response = await doFetch(options.endpoint, {
          body,
          credentials: "include",
          headers,
          method: "POST",
          signal: AbortSignal.timeout(uploadTimeoutMs),
        });
        // A pending write may still fail. Avoid an immediate retry storm while
        // the server is working, but keep these sequences for the next flush.
        if (response.status === 202 && !options.acknowledgeAccepted) {
          lastError = new Error("Replay persistence pending");
          break;
        }
        if (response.ok) return;
        lastError = new Error(`replay ingest responded ${response.status}`);
        if (
          response.status < 500 &&
          response.status !== 408 &&
          response.status !== 429
        ) {
          break;
        }
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error("replay upload failed");
  };

  const runFlush = async ({ through, manifest }: Capture): Promise<void> => {
    const snapshot = ring.filter((chunk) => chunk.seq <= through);
    const batches = batchByBytes(snapshot.map(toWire), maxBatchBytes);
    const results = await mapConcurrent(
      batches,
      maxUploadConcurrency,
      async (batch) => {
        try {
          await postBatch(batch, manifest);

          return batch.map((chunk) => chunk.seq);
        } catch {
          return [];
        }
      },
    );
    const acknowledged = new Set(results.flat());
    if (acknowledged.size > 0) {
      // Chunks can arrive while the snapshot uploads. Remove only snapshot
      // sequences the server acknowledged; failed and newly-recorded chunks
      // remain pending for the next flush.
      for (let index = ring.length - 1; index >= 0; index -= 1) {
        const chunk = ring[index];
        if (chunk !== undefined && acknowledged.has(chunk.seq)) {
          ring.splice(index, 1);
        }
      }
    }
  };

  // The recorder calls our synchronous ring upload before its first await.
  // Seal at signal time so a delayed upload excludes subsequent activity.
  const capture = (): Capture => {
    void recorder.flush();
    return { through: ring.at(-1)?.seq ?? -1, manifest: recorder.manifest() };
  };

  const drain = async (): Promise<void> => {
    try {
      while (queued && !stopped) {
        const next = queued;
        queued = undefined;
        activeThrough = next.through;
        await runFlush(next);
      }
    } finally {
      activeThrough = -1;
      activeFlush = null;
    }
  };

  const submit = (request: Capture) => {
    lastFlush = Date.now();
    requestedThrough = Math.max(requestedThrough, request.through);
    if (request.through > activeThrough) {
      queued = request;
      activeFlush ??= drain();
    }
    return activeFlush;
  };

  const cancelTrailing = () => {
    clearTimeout(timer);
    timer = undefined;
    trailing = undefined;
  };

  const flush = async (): Promise<string | null> => {
    if (stopped || typeof window === "undefined") return null;
    sessionMatters = true;
    cancelTrailing();
    await submit(capture());
    return recorder.replayId;
  };

  const flushThrottled = (): void => {
    if (stopped || typeof window === "undefined") return;
    sessionMatters = true;
    const request = capture();
    if (request.through <= activeThrough) return;
    const remaining = lastFlush + throttleMs - Date.now();
    if (remaining <= 0) {
      cancelTrailing();
      void submit(request)?.catch(() => undefined);
      return;
    }
    trailing = request;
    timer ??= setTimeout(() => {
      const pending = trailing;
      cancelTrailing();
      if (pending && !stopped) void submit(pending)?.catch(() => undefined);
    }, remaining);
  };

  const flushOnUnload = (): void => {
    if (stopped || !sessionMatters || typeof window === "undefined") return;
    const { manifest } = capture();
    const tail: WireChunk[] = [];
    let bytes = encoder.encode(
      JSON.stringify({ chunks: [], manifest }),
    ).byteLength;
    for (let index = ring.length - 1; index >= 0; index -= 1) {
      const chunk = ring[index];
      if (chunk === undefined) continue;
      const wire = toWire(chunk);
      const size =
        encoder.encode(JSON.stringify(wire)).byteLength + (tail.length ? 1 : 0);
      if (bytes + size > maxTailBytes) break;
      tail.unshift(wire);
      bytes += size;
    }
    if (tail.length === 0) return;
    void doFetch(options.endpoint, {
      body: JSON.stringify({
        chunks: tail,
        manifest,
      }),
      headers: { "content-type": "application/json" },
      keepalive: true,
      method: "POST",
    }).catch(() => undefined);
  };

  return {
    flush,
    flushOnUnload,
    flushThrottled,
    getReplayId: () => recorder.replayId,
    stop: async () => {
      stopped = true;
      cancelTrailing();
      queued = undefined;
      await recorder.stop();
      ring.length = 0;
    },
  };
};
