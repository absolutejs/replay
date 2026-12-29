// Inspect source without invoking the recorder or reading event data.
const root = "@absolutejs/replay";
const targets = [
  ...[root, root + "/recorder"].flatMap((from) => [
    { from, name: "createRecorder", methods: ["flush", "manifest", "stop"] },
    {
      from,
      name: "createReplayController",
      methods: [
        "getReplayId",
        "flush",
        "flushThrottled",
        "flushOnUnload",
        "stop",
      ],
    },
  ]),
  ...[root, root + "/player"].flatMap((from) => [
    { from, name: "createReplayPlayer", methods: ["play", "pause", "destroy"] },
    ...[
      "assembleReplay",
      "findReplayGaps",
      "trimToFirstSnapshot",
      "replayIncidentWindow",
    ].map((name) => ({ from, name })),
  ]),
  { from: root + "/health", name: "createReplayHealthChecks" },
];
function inspectReplay(r, { absent, unknown }) {
  const { call: c, get, errors, warnings, pending } = r;
  function check(v, k, test, optional = false) {
    if (optional && v === absent) return;
    if (v === unknown) pending.add(k);
    else if (!test(v)) errors.add("Check " + k);
  }
  const nonnegative = (v) => Number.isSafeInteger(v) && v >= 0;
  const text = (v) => typeof v === "string" && !!v.trim();
  const flag = (k) => check(get(k), k, (v) => typeof v === "boolean", true);
  function items(key) {
    const rows = key
      ? c.members(key, "list")
      : c.argumentMembers(0, "$self", "list");
    if (!rows) {
      const v = key ? get(key) : c.argumentLiteral(0);
      if (v === unknown) pending.add(key ?? "stream");
      else errors.add("Provide a list of " + (key ?? "replay entries"));
    }
    return rows;
  }
  function events(rows) {
    for (const row of rows ?? []) {
      check(row.literal("timestamp"), "event timestamp", Number.isFinite);
      check(row.literal("type"), "event type", nonnegative);
      if (row.literal("data") === absent) errors.add("Provide event data");
    }
  }
  function recorder(p) {
    for (const k of ["maxPendingChunks", "chunkMaxEvents", "chunkIntervalMs"])
      r.limit(p + k);
    for (const k of ["seqStart", "checkoutEveryNms"]) r.limit(p + k, 0);
    for (const k of ["maskAllInputs", "maskAllText", "recordCanvas"])
      flag(p + k);
    for (const k of ["blockClass", "blockSelector", "maskTextClass"])
      r.optionalText(p + k);
    for (const k of ["record", "clock", "onError", "onStartupTiming"])
      r.callback(p + k, true);
    if (r.prod && get(p + "maskAllInputs") === false)
      warnings.add("Review consent and input masking before recording");
    if (r.prod && get(p + "recordCanvas") === true)
      warnings.add("Review canvas contents before enabling capture");
  }
  if (c.method) {
    if (c.method === "play")
      check(
        c.argumentLiteral(0),
        "play offset",
        (v) => Number.isFinite(v) && v >= 0,
        true,
      );
    return;
  }
  switch (c.name) {
    case "createRecorder":
      r.text("project");
      r.callback("upload");
      r.optionalText("release");
      r.optionalText("environment");
      r.optionalText("replayId");
      recorder("");
      return;
    case "createReplayController":
      r.text("project");
      r.required("endpoint");
      r.endpoint("endpoint", true);
      r.optionalText("release");
      r.optionalText("environment");
      r.optionalText("persistSessionKey");
      for (const k of [
        "maxRingChunks",
        "maxBatchBytes",
        "maxTailBytes",
        "maxUploadConcurrency",
        "uploadTimeoutMs",
      ])
        r.limit(k);
      r.limit("flushThrottleMs", 0);
      r.callback("fetch", true);
      flag("acknowledgeAccepted");
      if (get("recorder") !== absent && r.object("recorder")) {
        recorder("recorder.");
        for (const k of [
          "upload",
          "project",
          "replayId",
          "release",
          "environment",
        ])
          if (
            get("recorder." + k) !== absent &&
            get("recorder." + k) !== unknown
          )
            errors.add("Configure " + k + " through the controller");
        if (get("recorder.checkoutEveryNms") === 0)
          warnings.add("Keep periodic snapshots for bounded replay history");
      }
      if (
        typeof get("maxTailBytes") === "number" &&
        get("maxTailBytes") > 65536
      )
        warnings.add("Keep unload payloads within the keepalive budget");
      if (get("acknowledgeAccepted") === true)
        warnings.add(
          "Verify durable queueing before treating HTTP 202 as persisted",
        );
      return;
    case "createReplayPlayer": {
      r.object("target");
      const rows = items("events");
      events(rows);
      if (rows && !rows.length) errors.add("Provide events for playback");
      flag("autoplay");
      flag("injectStyles");
      check(get("speed"), "speed", (v) => Number.isFinite(v) && v > 0, true);
      if (get("Replayer") !== absent) r.callback("Replayer");
      return;
    }
    case "assembleReplay":
    case "findReplayGaps": {
      const seen = new Set();
      for (const row of items() ?? []) {
        const seq = row.literal("seq");
        check(seq, "sequence", nonnegative);
        if (nonnegative(seq) && seen.has(seq))
          errors.add("Use a unique chunk sequence");
        seen.add(seq);
        check(row.literal("dropped"), "dropped", nonnegative, true);
        check(row.literal("project"), "project", text);
        check(row.literal("replayId"), "replayId", text);
        const from = row.literal("from"),
          to = row.literal("to");
        check(from, "from", Number.isFinite);
        check(to, "to", Number.isFinite);
        if (Number.isFinite(from) && Number.isFinite(to) && to < from)
          errors.add("Keep chunk timestamps in order");
        const rows = row.items("events");
        if (!rows) check(row.literal("events"), "events", () => false);
        events(rows);
      }
      return;
    }
    case "trimToFirstSnapshot":
    case "replayIncidentWindow":
      events(items());
      if (c.name === "replayIncidentWindow")
        check(
          c.argumentLiteral(1),
          "incident timestamp",
          Number.isFinite,
          true,
        );
      return;
    case "createReplayHealthChecks":
      r.optionalText("group");
      r.callback("now", true);
      r.limit("windowMs");
      r.limit("failAfter");
      r.limit("graceMs", 0);
      check(
        get("warnDroppedShare"),
        "warnDroppedShare",
        (v) => Number.isFinite(v) && v >= 0 && v <= 1,
        true,
      );
      if (get("exclude") !== absent)
        for (const row of items("exclude") ?? [])
          check(row.literal("$self"), "exclude", (v) =>
            ["replay_storage", "replay_dropped"].includes(v),
          );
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
