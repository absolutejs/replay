/**
 * Tests for @absolutejs/replay (under happy-dom, with injected rrweb fakes).
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import {
  assembleReplay,
  createRecorder,
  createReplayController,
  createReplayPlayer,
  type RecordConfig,
  type ReplayChunk,
  type ReplayEvent,
  type RrwebRecord,
  type RrwebReplayerConstructor,
  replayIncidentWindow,
  trimToFirstSnapshot,
  findReplayGaps,
} from "../src/index";

const event = (timestamp: number): ReplayEvent => ({
  data: {},
  timestamp,
  type: 3,
});

/** A fake rrweb `record`: captures the emit fn + config, records stop calls. */
const fakeRecorder = () => {
  const state: {
    emit?: (e: ReplayEvent) => void;
    config?: RecordConfig;
    stopped: boolean;
  } = { stopped: false };
  const record: RrwebRecord = (config) => {
    state.config = config;
    state.emit = config.emit;
    return () => {
      state.stopped = true;
    };
  };
  return { record, state };
};

const chunkOf = ({
  dropped,
  seq,
}: {
  dropped?: number;
  seq: number;
}): ReplayChunk => ({
  events: [],
  from: seq,
  project: "web",
  replayId: "r",
  seq,
  to: seq,
  ...(dropped === undefined ? {} : { dropped }),
});

describe("replay gaps", () => {
  test("say which chunks are missing, and which the browser dropped", () => {
    expect(findReplayGaps([])).toEqual({ droppedInBrowser: 0, missing: [] });
    expect(
      findReplayGaps([
        chunkOf({ seq: 5 }),
        chunkOf({ dropped: 2, seq: 8 }),
        chunkOf({ seq: 4 }),
      ]),
    ).toEqual({ droppedInBrowser: 2, missing: [6, 7] });
  });
});

describe("recorder bundle", () => {
  test("keeps the lazy rrweb recorder chunk below the full-player bundle", async () => {
    const result = await Bun.build({
      entrypoints: [`${import.meta.dir}/fixtures/recorder-entry.ts`],
      minify: true,
      splitting: true,
      target: "browser",
    });
    expect(result.success).toBe(true);

    const chunks = result.outputs.filter(
      (output) => output.kind === "chunk" && output.path.endsWith(".js"),
    );
    const largestChunkBytes = Math.max(...chunks.map((output) => output.size));

    // rrweb 2.1.1's namespace import is about 270 KB minified. The separately
    // compiled recorder engine is about 77 KB.
    expect(largestChunkBytes).toBeLessThan(120_000);
  });

  test("keeps packaged recorder and player engines distinct in a consumer build", async () => {
    const temp = await mkdtemp(`${import.meta.dir}/.consumer-build-`);
    try {
      const packageResult = await Bun.build({
        entrypoints: [
          `${import.meta.dir}/../src/player.ts`,
          `${import.meta.dir}/../src/recorder.ts`,
        ],
        external: [
          "@absolutejs/manifest",
          "@absolutejs/manifest/*",
          "typebox",
          "typebox/*",
          "rrweb",
          "rrweb/*",
        ],
        outdir: `${temp}/package`,
        root: `${import.meta.dir}/../src`,
        sourcemap: "external",
        splitting: true,
        target: "browser",
      });
      expect(packageResult.success).toBe(true);

      const entry = `${temp}/consumer.ts`;
      await Bun.write(
        entry,
        'export { createReplayPlayer } from "./package/player.js";\n' +
          'export { createReplayController } from "./package/recorder.js";\n',
      );
      const consumerResult = await Bun.build({
        entrypoints: [entry],
        minify: true,
        splitting: true,
        target: "browser",
      });
      expect(consumerResult.success).toBe(true);

      const chunkBytes = consumerResult.outputs
        .filter(
          (output) => output.kind === "chunk" && output.path.endsWith(".js"),
        )
        .map((output) => output.size);

      expect(chunkBytes.some((size) => size > 60_000 && size < 120_000)).toBe(
        true,
      );
      expect(chunkBytes.some((size) => size > 250_000)).toBe(true);
    } finally {
      await rm(temp, { force: true, recursive: true });
    }
  });
});

describe("createRecorder", () => {
  test("replayId is available synchronously (for the beacon seam)", () => {
    const { record } = fakeRecorder();
    const recorder = createRecorder({
      project: "web",
      record,
      upload: () => {},
    });
    expect(typeof recorder.replayId).toBe("string");
    expect(recorder.replayId.length).toBeGreaterThan(0);
  });

  test("chunks by size, increments seq, carries from/to + events", async () => {
    const { record, state } = fakeRecorder();
    const uploads: ReplayChunk[] = [];
    createRecorder({
      chunkMaxEvents: 3,
      project: "web",
      record,
      upload: (chunk) => {
        uploads.push(chunk);
      },
    });
    state.emit!(event(10));
    state.emit!(event(20));
    state.emit!(event(30)); // hits chunkMaxEvents → flush
    await Promise.resolve();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({
      from: 10,
      project: "web",
      seq: 0,
      to: 30,
    });
    expect(uploads[0]?.events).toHaveLength(3);

    state.emit!(event(40));
    state.emit!(event(50));
    state.emit!(event(60));
    await Promise.resolve();
    expect(uploads).toHaveLength(2);
    expect(uploads[1]?.seq).toBe(1);
  });

  test("seqStart resumes chunk numbering (cross-reload continuity)", async () => {
    const { record, state } = fakeRecorder();
    const uploads: ReplayChunk[] = [];
    createRecorder({
      chunkMaxEvents: 1,
      project: "web",
      record,
      seqStart: 7,
      upload: (chunk) => {
        uploads.push(chunk);
      },
    });
    state.emit!(event(10));
    state.emit!(event(20));
    await Promise.resolve();
    expect(uploads[0]?.seq).toBe(7);
    expect(uploads[1]?.seq).toBe(8);
  });

  test("forwards a default periodic checkout to rrweb", () => {
    const { record, state } = fakeRecorder();
    createRecorder({ project: "web", record, upload: () => {} });
    expect(state.config?.checkoutEveryNms).toBe(60_000);
  });

  test("manual flush emits a partial chunk; empty flush is a no-op", async () => {
    const { record, state } = fakeRecorder();
    const uploads: ReplayChunk[] = [];
    const recorder = createRecorder({
      project: "web",
      record,
      upload: (chunk) => {
        uploads.push(chunk);
      },
    });
    await recorder.flush(); // nothing buffered
    expect(uploads).toHaveLength(0);
    state.emit!(event(5));
    await recorder.flush();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.events).toHaveLength(1);
  });

  test("manifest reflects chunk count + duration", async () => {
    const { record, state } = fakeRecorder();
    const recorder = createRecorder({
      clock: () => 1000,
      project: "web",
      record,
      release: "v1",
      upload: () => {},
    });
    state.emit!(event(1500));
    await recorder.flush();
    const manifest = recorder.manifest();
    expect(manifest.chunkCount).toBe(1);
    expect(manifest.durationMs).toBe(500); // lastTimestamp(1500) - startedAt(1000)
    expect(manifest.release).toBe("v1");
    expect(manifest.replayId).toBe(recorder.replayId);
  });

  test("stop() flushes the final chunk + calls rrweb's stop handler", async () => {
    const { record, state } = fakeRecorder();
    const uploads: ReplayChunk[] = [];
    const recorder = createRecorder({
      project: "web",
      record,
      upload: (chunk) => {
        uploads.push(chunk);
      },
    });
    state.emit!(event(100));
    await recorder.stop();
    expect(state.stopped).toBe(true);
    expect(uploads).toHaveLength(1);
  });

  test("masks inputs by default; respects overrides", () => {
    const safe = fakeRecorder();
    createRecorder({ project: "web", record: safe.record, upload: () => {} });
    expect(safe.state.config?.maskAllInputs).toBe(true);
    expect(safe.state.config?.blockClass).toBe("rr-block");

    const open = fakeRecorder();
    createRecorder({
      maskAllInputs: false,
      maskAllText: true,
      project: "web",
      record: open.record,
      upload: () => {},
    });
    expect(open.state.config?.maskAllInputs).toBe(false);
    expect(open.state.config?.maskTextSelector).toBe("*");
  });

  test("forwards a block selector for extension and third-party DOM", () => {
    const { record, state } = fakeRecorder();
    createRecorder({
      blockSelector: "[data-extension-owned]",
      project: "web",
      record,
      upload: () => {},
    });
    expect(state.config?.blockSelector).toBe("[data-extension-owned]");
  });

  test("upload failures are routed to onError, never thrown", async () => {
    const { record, state } = fakeRecorder();
    const errors: unknown[] = [];
    const recorder = createRecorder({
      onError: (e) => errors.push(e),
      project: "web",
      record,
      upload: () => {
        throw new Error("S3 down");
      },
    });
    state.emit!(event(1));
    await recorder.flush();
    expect((errors[0] as Error).message).toBe("S3 down");
  });
});

describe("createReplayController", () => {
  test("keeps an accepted batch until the endpoint confirms persistence", async () => {
    const { record, state } = fakeRecorder();
    let requests = 0;
    const controller = createReplayController({
      endpoint: "/ingest/replay",
      project: "web",
      recorder: { chunkMaxEvents: 1, record },
      fetch: async () =>
        new Response(null, { status: ++requests === 1 ? 202 : 204 }),
    });
    state.emit!(event(1));
    await controller.flush();
    expect(requests).toBe(1);
    await controller.flush();
    expect(requests).toBe(2);
    await controller.flush();
    expect(requests).toBe(2);
  });

  test("durable queues can explicitly acknowledge 202 responses", async () => {
    const { record, state } = fakeRecorder();
    let requests = 0;
    const controller = createReplayController({
      acknowledgeAccepted: true,
      fetch: async () => {
        requests += 1;

        return new Response(null, { status: 202 });
      },
      project: "web",
      recorder: { chunkMaxEvents: 1, record },
      endpoint: "/ingest/replay",
    });
    state.emit!(event(1));
    await controller.flush();
    await controller.flush();
    expect(requests).toBe(1);
  });

  test("a requested chunk evicted before it got through is reported; context is not", async () => {
    const { record, state } = fakeRecorder();
    let healthy = false;
    const posted: { dropped?: number; seq: number }[] = [];
    const controller = createReplayController({
      endpoint: "/ingest/replay",
      fetch: async (_url, init) => {
        if (!healthy) return new Response(null, { status: 400 });
        const raw = new Uint8Array(
          await new Response(init?.body ?? null).arrayBuffer(),
        );
        const gzip =
          new Headers(init?.headers).get("content-encoding") === "gzip";
        const body = JSON.parse(
          new TextDecoder().decode(gzip ? Bun.gunzipSync(raw) : raw),
        ) as { chunks: { dropped?: number; seq: number }[] };
        for (const chunk of body.chunks)
          posted.push({
            seq: chunk.seq,
            ...(chunk.dropped === undefined ? {} : { dropped: chunk.dropped }),
          });
        return new Response(null, { status: 204 });
      },
      maxRingChunks: 2,
      project: "web",
      recorder: { chunkMaxEvents: 1, record },
    });
    state.emit!(event(1));
    state.emit!(event(2));
    await controller.flush(); // asks for 0 and 1, which fail
    // 0 and 1 are evicted though asked for; 2 is evicted as plain context.
    for (const at of [3, 4, 5]) state.emit!(event(at));
    healthy = true;
    await controller.flush();
    expect(posted).toEqual([
      { dropped: 1, seq: 3 },
      { dropped: 1, seq: 4 },
    ]);
  });

  test("retains failed chunks and retries them on the next flush", async () => {
    const { record, state } = fakeRecorder();
    let requests = 0;
    let healthy = false;
    const controller = createReplayController({
      fetch: async () => {
        requests += 1;

        return new Response(null, { status: healthy ? 204 : 400 });
      },
      project: "web",
      recorder: { chunkMaxEvents: 1, record },
      endpoint: "/ingest/replay",
    });
    state.emit!(event(1));
    await controller.flush();
    healthy = true;
    await controller.flush();
    await controller.flush();
    expect(requests).toBe(2);
  });

  test("coalesces racing flushes and bounds batch upload concurrency", async () => {
    const { record, state } = fakeRecorder();
    let active = 0;
    let maxActive = 0;
    let requests = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = createReplayController({
      fetch: async () => {
        requests += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate;
        active -= 1;

        return new Response(null, { status: 204 });
      },
      maxBatchBytes: 1,
      maxUploadConcurrency: 2,
      project: "web",
      recorder: { chunkMaxEvents: 1, record },
      endpoint: "/ingest/replay",
    });
    for (let timestamp = 1; timestamp <= 5; timestamp += 1) {
      state.emit!(event(timestamp));
    }
    const first = controller.flush();
    const second = controller.flush();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(active).toBe(2);
    release();
    await Promise.all([first, second]);
    expect(requests).toBe(5);
    expect(maxActive).toBe(2);
  });

  test("applies a deadline to each batch request", async () => {
    const { record, state } = fakeRecorder();
    let signal: AbortSignal | null | undefined;
    const controller = createReplayController({
      fetch: async (_input, init) => {
        signal = init?.signal;

        return new Response(null, { status: 204 });
      },
      project: "web",
      recorder: { chunkMaxEvents: 1, record },
      endpoint: "/ingest/replay",
      uploadTimeoutMs: 25,
    });
    state.emit!(event(1));
    await controller.flush();
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

describe("assembleReplay", () => {
  test("orders chunks by seq and flattens their events", () => {
    const mk = (seq: number, ts: number): ReplayChunk => ({
      events: [event(ts)],
      from: ts,
      project: "web",
      replayId: "r",
      seq,
      to: ts,
    });
    const events = assembleReplay([mk(2, 30), mk(0, 10), mk(1, 20)]);
    expect(events.map((e) => e.timestamp)).toEqual([10, 20, 30]);
  });
});

describe("createReplayPlayer", () => {
  test("constructs rrweb's Replayer with events + target and autoplays", async () => {
    const calls: { events: ReplayEvent[]; played: boolean; root?: Element } = {
      events: [],
      played: false,
    };
    const FakeReplayer = function (
      this: unknown,
      events: ReplayEvent[],
      config?: { root?: Element },
    ) {
      calls.events = events;
      calls.root = config?.root;
      return {
        destroy: () => {},
        pause: () => {},
        play: () => {
          calls.played = true;
        },
      };
    } as unknown as RrwebReplayerConstructor;

    const target = document.createElement("div");
    const events = [event(1), event(2)];
    const player = await createReplayPlayer({
      Replayer: FakeReplayer,
      events,
      target,
    });
    expect(calls.events).toEqual(events);
    expect(calls.root).toBe(target);
    expect(calls.played).toBe(true);
    expect(typeof player.pause).toBe("function");
  });

  test("autoplay:false does not play", async () => {
    let played = false;
    const FakeReplayer = function () {
      return {
        destroy: () => {},
        pause: () => {},
        play: () => {
          played = true;
        },
      };
    } as unknown as RrwebReplayerConstructor;
    await createReplayPlayer({
      Replayer: FakeReplayer,
      autoplay: false,
      events: [event(1)],
      target: document.createElement("div"),
    });
    expect(played).toBe(false);
  });

  test("injects the replayer baseline CSS once per document", async () => {
    const FakeReplayer = function () {
      return { destroy: () => {}, pause: () => {}, play: () => {} };
    } as unknown as RrwebReplayerConstructor;
    document
      .querySelectorAll("#absolutejs-replay-baseline")
      .forEach((node) => node.remove());
    await createReplayPlayer({
      Replayer: FakeReplayer,
      events: [event(1)],
      target: document.createElement("div"),
    });
    await createReplayPlayer({
      Replayer: FakeReplayer,
      events: [event(1)],
      target: document.createElement("div"),
    });
    const tags = document.querySelectorAll("#absolutejs-replay-baseline");
    expect(tags.length).toBe(1);
    expect(tags[0]?.textContent).toContain(
      ".replayer-wrapper {\n  position: relative;\n}",
    );
    expect(tags[0]?.textContent).toContain(".replayer-mouse-tail");
  });

  test("injectStyles:false leaves the document alone", async () => {
    const FakeReplayer = function () {
      return { destroy: () => {}, pause: () => {}, play: () => {} };
    } as unknown as RrwebReplayerConstructor;
    document
      .querySelectorAll("#absolutejs-replay-baseline")
      .forEach((node) => node.remove());
    await createReplayPlayer({
      Replayer: FakeReplayer,
      events: [event(1)],
      injectStyles: false,
      target: document.createElement("div"),
    });
    expect(document.querySelector("#absolutejs-replay-baseline")).toBe(null);
  });
});

describe("trimToFirstSnapshot", () => {
  const meta = (timestamp: number): ReplayEvent => ({
    data: {},
    timestamp,
    type: 4,
  });
  const fullSnapshot = (timestamp: number): ReplayEvent => ({
    data: {},
    timestamp,
    type: 2,
  });

  test("drops leading mutations before the first Meta+FullSnapshot", () => {
    const events = [event(1), event(2), meta(3), fullSnapshot(4), event(5)];
    expect(trimToFirstSnapshot(events)).toEqual([
      meta(3),
      fullSnapshot(4),
      event(5),
    ]);
  });

  test("leaves an already-anchored stream untouched", () => {
    const events = [meta(1), fullSnapshot(2), event(3)];
    expect(trimToFirstSnapshot(events)).toEqual(events);
  });

  test("returns input unchanged when no FullSnapshot exists", () => {
    const events = [event(1), event(2)];
    expect(trimToFirstSnapshot(events)).toEqual(events);
  });
});

describe("incident recording", () => {
  const fixture = (
    overrides: Partial<Parameters<typeof createReplayController>[0]> = {},
  ) => {
    const { record, state } = fakeRecorder();
    const times: number[][] = [];
    const controller = createReplayController({
      endpoint: "/replay",
      project: "test",
      recorder: { record },
      fetch: async (_, init) => {
        const body = new Response(init?.body);
        const decoded = new Headers(init?.headers).has("content-encoding")
          ? new Response(
              body.body!.pipeThrough(new DecompressionStream("gzip")),
            )
          : body;
        const data = (await decoded.json()) as { chunks: ReplayChunk[] };
        times.push(
          data.chunks.flatMap((chunk) => chunk.events.map((e) => e.timestamp)),
        );
        return new Response(null, { status: 204 });
      },
      ...overrides,
    });
    return {
      times,
      controller,
      emit: (t: number) => state.emit!(event(t)),
      state,
    };
  };

  test("racing reports capture the latest requested sequence exactly once", async () => {
    const { times, controller, emit } = fixture();
    emit(1);
    const a = controller.flush();
    emit(2);
    const b = controller.flush();
    emit(3);
    const c = controller.flush();
    emit(4);
    await Promise.all([a, b, c]);
    expect(times).toEqual([[1], [2, 3]]);
    await controller.stop();
  });
  test("throttled signals coalesce through the last signal only", async () => {
    const { times, controller, emit } = fixture({ flushThrottleMs: 60 });
    emit(1);
    controller.flushThrottled();
    emit(2);
    controller.flushThrottled();
    emit(3);
    controller.flushThrottled();
    emit(4);
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(times).toEqual([[1], [2, 3]]);
    await controller.stop();
  });
  test("stop cancels pending auto-uploads and unload", async () => {
    const { times, controller, emit } = fixture({ flushThrottleMs: 50 });
    await controller.flush();
    emit(1);
    controller.flushThrottled();
    await controller.stop();
    controller.flushOnUnload();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(times).toEqual([]);
  });
  test("unload seals open events only after a report and counts UTF-8 bytes", async () => {
    const bodies: string[] = [];
    const { controller, emit, state } = fixture({
      maxTailBytes: 600,
      fetch: async (_, init) => {
        if (init?.keepalive) bodies.push(String(init.body));
        return new Response(null, { status: 204 });
      },
    });
    emit(1);
    controller.flushOnUnload();
    expect(bodies).toHaveLength(0);
    await controller.flush();
    emit(2);
    controller.flushOnUnload();
    expect(JSON.parse(bodies[0]!).chunks[0].events[0].timestamp).toBe(2);
    state.emit!({ ...event(3), data: "界".repeat(170) });
    controller.flushOnUnload();
    expect(bodies).toHaveLength(1);
    await controller.stop();
  });

  test("only activity near an incident with a preceding snapshot offers a jump", () => {
    const events = [event(0), { ...event(1000), type: 2 }, event(50000)];
    expect(replayIncidentWindow(events, 100).status).toBe("starts-later");
    expect(replayIncidentWindow(events, 30000)).toEqual({
      durationMs: 49000,
      playFromMs: null,
      status: "quiet",
    });
    expect(replayIncidentWindow(events, 50000).playFromMs).toBe(39000);
    expect(replayIncidentWindow(events, 50001).status).toBe("ends-earlier");
    expect(replayIncidentWindow(events, 70000).playFromMs).toBeNull();
    expect(replayIncidentWindow([event(20)], 20).status).toBe("no-snapshot");
    expect(replayIncidentWindow([]).durationMs).toBe(0);
  });
});

describe("createRecorder failed uploads", () => {
  test("failed chunks are retried with the same seq after a backoff", async () => {
    const { record, state } = fakeRecorder();
    let now = 0;
    let down = true;
    const sent: number[] = [];
    const errors: unknown[] = [];
    const recorder = createRecorder({
      chunkIntervalMs: 1_000,
      chunkMaxEvents: 1,
      clock: () => now,
      onError: (error) => errors.push(error),
      project: "web",
      record,
      upload: async (chunk) => {
        if (down) throw new Error("ingest down");
        sent.push(chunk.seq);
      },
    });
    state.emit!(event(10));
    await Bun.sleep(0);
    state.emit!(event(20));
    await Bun.sleep(0);
    expect(errors).toHaveLength(2);
    down = false;
    // A new chunk still goes out at once; the failed ones wait out the backoff.
    state.emit!(event(30));
    await Bun.sleep(0);
    expect(sent).toEqual([2]);
    now = 1_500;
    await recorder.flush();
    expect(sent).toEqual([2, 0, 1]);
    await recorder.stop();
  });

  test("the retry queue is bounded", async () => {
    const { record, state } = fakeRecorder();
    let down = true;
    const sent: number[] = [];
    const recorder = createRecorder({
      chunkMaxEvents: 1,
      maxPendingChunks: 2,
      project: "web",
      record,
      upload: async (chunk) => {
        if (down) throw new Error("ingest down");
        sent.push(chunk.seq);
      },
    });
    for (const at of [10, 20, 30, 40]) {
      state.emit!(event(at));
      await Bun.sleep(0);
    }
    down = false;
    await recorder.stop();
    expect(sent).toEqual([2, 3]);
  });

  test("dropped chunks are reported once, by the next chunk", async () => {
    const { record, state } = fakeRecorder();
    let down = true;
    const sent: { dropped?: number; seq: number }[] = [];
    const recorder = createRecorder({
      chunkMaxEvents: 1,
      maxPendingChunks: 1,
      project: "web",
      record,
      upload: async (chunk) => {
        if (down) throw new Error("ingest down");
        sent.push({
          seq: chunk.seq,
          ...(chunk.dropped === undefined ? {} : { dropped: chunk.dropped }),
        });
      },
    });
    // 0 is dropped; 2 carries that and is dropped too, taking its count along.
    for (const at of [10, 20, 30, 40]) {
      state.emit!(event(at));
      await Bun.sleep(0);
    }
    down = false;
    state.emit!(event(50));
    await Bun.sleep(0);
    await recorder.stop();
    expect(sent).toEqual([
      { dropped: 2, seq: 4 },
      { dropped: 1, seq: 3 },
    ]);
    expect(findReplayGaps(sent.map((each) => chunkOf(each)))).toEqual({
      droppedInBrowser: 3,
      missing: [],
    });
  });
});
