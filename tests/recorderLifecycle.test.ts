import { expect, test } from "bun:test";
import {
  createRecorder,
  createReplayController,
  type RecordConfig,
} from "../src/recorder";
const event = { data: {}, timestamp: 10, type: 3 };

test("stopping twice releases once and rejects late recorder callbacks", async () => {
  let emit!: RecordConfig["emit"];
  let releases = 0;
  const sent: number[] = [];
  const r = createRecorder({
    project: "fixture",
    record(config) {
      emit = config.emit;
      return () => {
        releases++;
      };
    },
    upload: (chunk) => {
      sent.push(chunk.seq);
    },
  });
  emit(event);
  await Promise.all([r.stop(), r.stop()]);
  emit(event);
  await r.flush();
  expect(sent).toEqual([0]);
  expect(releases).toBe(1);
  expect(r.manifest().chunkCount).toBe(1);
});

test("stop waits for a size-triggered upload and retries a late failure", async () => {
  let emit!: RecordConfig["emit"];
  const gate = Promise.withResolvers<void>();
  const sent: number[] = [];
  const r = createRecorder({
    project: "fixture",
    chunkMaxEvents: 1,
    record(config) {
      emit = config.emit;
      return () => {};
    },
    async upload(chunk) {
      sent.push(chunk.seq);
      if (sent.length === 1) {
        await gate.promise;
        throw Error("offline");
      }
    },
  });
  emit(event);
  let finished = false;
  const stop = r.stop().then(() => {
    finished = true;
  });
  await Bun.sleep(0);
  const early = finished;
  gate.resolve();
  await stop;
  expect(early).toBe(false);
  expect(sent).toEqual([0, 0]);
});

test("a broken error observer cannot interrupt retry bookkeeping", async () => {
  let emit!: RecordConfig["emit"];
  let attempts = 0;
  const r = createRecorder({
    project: "fixture",
    record(config) {
      emit = config.emit;
      return () => {};
    },
    onError() {
      throw Error("observer");
    },
    upload() {
      if (++attempts === 1) throw Error("offline");
    },
  });
  emit(event);
  try {
    await r.flush();
  } finally {
    await r.stop();
  }
  expect(attempts).toBe(2);
});

test("invalid ring size is rejected before starting the recorder", () => {
  for (const maxRingChunks of [-1, 0, 1.5, Infinity, NaN])
    expect(() =>
      createReplayController({
        project: "fixture",
        endpoint: "/replay",
        maxRingChunks,
        recorder: { record: () => undefined },
      }),
    ).toThrow("maxRingChunks");
});
