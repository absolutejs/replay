import { beforeEach, describe, expect, test } from "bun:test";
import {
  clearReplayHealthLog,
  createReplayHealthChecks,
  recordReplayChunk,
  replayFailure,
  watchReplayStore,
  type ReplayHealthCheckName,
  type ReplayHealthOptions,
} from "../src/health";

const run = async (
  name: ReplayHealthCheckName,
  options: ReplayHealthOptions = {},
) => {
  const check = createReplayHealthChecks({ graceMs: 0, ...options }).find(
    (candidate) => candidate.name === name,
  );
  if (!check) throw new Error(`no ${name}`);
  return check.check();
};

beforeEach(clearReplayHealthLog);

describe("replay health checks", () => {
  test("pass when nothing has happened, and describe themselves", async () => {
    const checks = createReplayHealthChecks();
    expect(checks.map((check) => check.name)).toEqual([
      "replay_storage",
      "replay_dropped",
    ]);
    for (const check of checks) {
      expect(check.describe?.audience).toBe("team");
      expect(check.describe?.source).toBe("@absolutejs/replay");
      expect((await check.check()).status).toBe("pass");
    }
  });

  test("a store that keeps failing fails, a refused password at once", async () => {
    let refuse: unknown;
    const store = watchReplayStore({
      put: async (_chunk: unknown) => {
        if (refuse) throw refuse;
      },
    });
    await store.put({});
    refuse = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    for (let index = 0; index < 2; index += 1)
      await expect(store.put({})).rejects.toThrow();
    expect((await run("replay_storage")).status).toBe("warn");
    await expect(store.put({})).rejects.toThrow();
    expect(await run("replay_storage")).toMatchObject({
      message: "The replay store failed 3 times in a row: it can't be reached",
      status: "fail",
    });
    await store.put({}).catch(() => undefined);
    clearReplayHealthLog();
    refuse = Object.assign(new Error("password authentication failed"), {
      code: "28P01",
    });
    await expect(store.put({})).rejects.toThrow();
    expect((await run("replay_storage")).status).toBe("fail");
  });

  test("an adapter can say what kind of failure it is", async () => {
    const store = watchReplayStore({
      get: async () => {
        throw replayFailure("schema", "replay_chunks is missing");
      },
    });
    await expect(store.get()).rejects.toThrow();
    expect((await run("replay_storage")).message).toContain(
      "its tables are missing or out of date",
    );
  });

  test("what browsers dropped warns past a share of many, and never fails", async () => {
    for (let index = 0; index < 18; index += 1) recordReplayChunk();
    recordReplayChunk({ dropped: 1 });
    expect(await run("replay_dropped")).toMatchObject({
      message: "Browsers dropped 1 chunk in the last 15 min",
      observed: { arrived: 19, dropped: 1 },
      status: "pass",
    });
    recordReplayChunk({ dropped: 2 });
    expect(await run("replay_dropped")).toMatchObject({
      message:
        "Browsers dropped 3 chunks they couldn't upload in the last 15 min (13%)",
      observed: { arrived: 20, dropped: 3 },
      status: "warn",
    });
    // Nonsense is bounded or ignored.
    clearReplayHealthLog();
    recordReplayChunk({ dropped: -5 });
    recordReplayChunk({ dropped: "lots" });
    recordReplayChunk({ dropped: 1e12 });
    expect((await run("replay_dropped")).observed).toMatchObject({
      arrived: 3,
      dropped: 10_000,
    });
  });
});
