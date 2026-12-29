// Static checks only. Never evaluate caller expressions or report option values.
const targets = [
  {
    name: "createRecorder",
    from: "@absolutejs/replay/recorder",
    fields: {
      project: "string",
      upload: "function",
      maxPendingChunks: "number",
      replayId: "string",
      release: "string",
      environment: "string",
      chunkIntervalMs: "number",
      chunkMaxEvents: "number",
      seqStart: "number",
      maskAllInputs: "boolean",
      maskAllText: "boolean",
      blockClass: "string",
      blockSelector: "string",
      maskTextClass: "string",
      recordCanvas: "boolean",
      checkoutEveryNms: "number",
      record: "function",
      clock: "function",
      onError: "function",
      onStartupTiming: "function",
    },
  },
  {
    name: "createReplayController",
    from: "@absolutejs/replay/recorder",
    fields: {
      endpoint: "string",
      project: "string",
      release: "string",
      environment: "string",
      maxRingChunks: "number",
      flushThrottleMs: "number",
      maxBatchBytes: "number",
      maxTailBytes: "number",
      acknowledgeAccepted: "boolean",
      maxUploadConcurrency: "number",
      uploadTimeoutMs: "number",
      persistSessionKey: "string",
      fetch: "function",
    },
  },
  {
    name: "createRecorder",
    from: "@absolutejs/replay",
    fields: {
      project: "string",
      upload: "function",
      maxPendingChunks: "number",
      replayId: "string",
      release: "string",
      environment: "string",
      chunkIntervalMs: "number",
      chunkMaxEvents: "number",
      seqStart: "number",
      maskAllInputs: "boolean",
      maskAllText: "boolean",
      blockClass: "string",
      blockSelector: "string",
      maskTextClass: "string",
      recordCanvas: "boolean",
      checkoutEveryNms: "number",
      record: "function",
      clock: "function",
      onError: "function",
      onStartupTiming: "function",
    },
  },
  {
    name: "createReplayController",
    from: "@absolutejs/replay",
    fields: {
      endpoint: "string",
      project: "string",
      release: "string",
      environment: "string",
      maxRingChunks: "number",
      flushThrottleMs: "number",
      maxBatchBytes: "number",
      maxTailBytes: "number",
      acknowledgeAccepted: "boolean",
      maxUploadConcurrency: "number",
      uploadTimeoutMs: "number",
      persistSessionKey: "string",
      fetch: "function",
    },
  },
];
function inspectReplay(review, { absent, unknown }) {
  const { call, errors, pending } = review;
  const target = targets.find(
    (entry) => entry.name === call.name && entry.from === call.from,
  );
  for (const [key, kind] of Object.entries(target.fields)) {
    const field = call.argumentField?.(0, key);
    if (!field || field.literal === absent) {
      continue;
    }
    const { literal: value, callback } = field;
    if (value === unknown && callback === unknown) {
      pending.add(key);
      continue;
    }
    const valid = Array.isArray(kind)
      ? kind.includes(value)
      : kind === "function"
        ? callback === true
        : typeof value === kind;
    if (!valid) {
      errors.add(
        "Set " +
          key +
          " to " +
          (Array.isArray(kind) ? "one of " + kind.join(", ") : "a " + kind),
      );
      continue;
    }
    if (["project"].includes(key) && !(value.trim().length > 0))
      errors.add("Use nonblank text for " + key);
    if (
      ["maxPendingChunks", "chunkMaxEvents", "chunkIntervalMs"].includes(key) &&
      !(Number.isSafeInteger(value) && value > 0)
    )
      errors.add("Use a positive integer for " + key);
    if (
      ["seqStart"].includes(key) &&
      !(Number.isSafeInteger(value) && value >= 0)
    )
      errors.add("Use a nonnegative integer for " + key);
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "replay diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectReplay);
  },
};
