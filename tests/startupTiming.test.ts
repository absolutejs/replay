import { expect, test } from "bun:test";
import {
  createRecorder,
  type RecorderStartupTiming,
  type RecordConfig,
} from "../src/recorder";

test("startup timings distinguish recorder call from a deferred first snapshot and never repeat at checkout", async () => {
  const timings: RecorderStartupTiming[] = [];
  let config: RecordConfig | undefined;
  const recorder = createRecorder({
    project: "test",
    upload: async () => {},
    record: (value) => {
      config = value;
      return () => {};
    },
    onStartupTiming: (value) => timings.push(value),
  });
  expect(timings.map((value) => value.phase)).toEqual(["record-call"]);
  config!.emit({ type: 2, timestamp: Date.now(), data: {} });
  config!.emit({ type: 2, timestamp: Date.now(), data: {} });
  expect(timings.map((value) => value.phase)).toEqual([
    "record-call",
    "first-snapshot",
  ]);
  expect(
    timings.every(
      (value) => value.durationMs >= 0 && value.outcome === "completed",
    ),
  ).toBe(true);
  await recorder.stop();
});

test("startup diagnostic hook failures cannot break recording or mask recorder failure", async () => {
  const failure = new Error("recorder failed");
  const failures: unknown[] = [];
  const timings: RecorderStartupTiming[] = [];
  const recorder = createRecorder({
    project: "test",
    upload: async () => {},
    record: () => {
      throw failure;
    },
    onStartupTiming: (value) => {
      timings.push(value);
      throw new Error("diagnostic failure");
    },
    onError: (error) => failures.push(error),
  });
  expect(failures).toEqual([failure]);
  expect(timings.map((value) => [value.phase, value.outcome])).toEqual([
    ["record-call", "failed"],
  ]);
  await recorder.stop();
});
