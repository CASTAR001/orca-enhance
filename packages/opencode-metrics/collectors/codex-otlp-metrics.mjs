// scripts/codex-otlp-metrics.mjs
import { isAbsolute as isAbsolute2, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// lib/metrics-core/export-store.mjs
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix, win32 as win322 } from "node:path";

// lib/metrics-core/identity.mjs
import { win32 } from "node:path";
function directoryKey(path) {
  return /^[a-z]:[\\/]|^\\\\/i.test(path) ? win32.normalize(path).toLowerCase() : path;
}

// lib/metrics-core/export-store.mjs
var codexThreadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
var sessionId = (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,180}$/.test(id);
var snapshotName = /^(?:\d{16}|\d{20})-[a-f0-9-]{36}\.json$/;
function snapshotDirectory(store, harness, cwd, id) {
  if (!isAbsolute(store)) throw Error("Use an absolute path to a private metrics directory.");
  if (harness === "codex") {
    if (typeof id !== "string" || !codexThreadId.test(id)) return;
    return join(store, createHash("sha256").update(JSON.stringify(["codex", id.toLowerCase()])).digest("hex"));
  }
  if (harness !== "antigravity" || !sessionId(id) || typeof cwd !== "string" || !posix.isAbsolute(cwd) && !win322.isAbsolute(cwd)) return;
  const canonical = directoryKey(cwd);
  const key = createHash("sha256").update(JSON.stringify(["antigravity", canonical, id])).digest("hex");
  return join(store, key);
}
function privateDirectory(path) {
  const st = lstatSync(path);
  return st.isDirectory() && (process.platform === "win32" || (st.mode & 63) === 0 && st.uid === process.getuid());
}
function snapshots(dir) {
  try {
    return readdirSync(dir).filter((name) => snapshotName.test(name)).sort().reverse();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}
function readExport(store, dir) {
  if (!dir) return null;
  try {
    if (!privateDirectory(store) || !privateDirectory(dir)) return null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const [name] = snapshots(dir);
    if (!name) return null;
    try {
      const file = join(dir, name);
      const st = lstatSync(file);
      if (!st.isFile() || st.size > 4096 || process.platform !== "win32" && (st.mode & 63) !== 0) return null;
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      if (error.code !== "ENOENT") throw error;
    }
  }
  return null;
}
function prepareExportStore(store) {
  if (!isAbsolute(store)) throw Error("Use an absolute path to a private metrics directory.");
  mkdirSync(store, { recursive: true, mode: 448 });
  if (!privateDirectory(store)) throw Error("Use a dedicated private metrics directory.");
}
function writeExport(store, dir, order, value) {
  prepareExportStore(store);
  mkdirSync(dir, { recursive: true, mode: 448 });
  if (!privateDirectory(dir))
    throw Error("The session metrics directory must be private.");
  const name = order + "-" + randomUUID();
  const tmp = join(dir, name + ".tmp");
  writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 384 });
  try {
    renameSync(tmp, join(dir, name + ".json"));
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
  for (const old of snapshots(dir).slice(1)) {
    try {
      unlinkSync(join(dir, old));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return true;
}

// lib/metrics-core/codex-otlp.mjs
var keys = /* @__PURE__ */ new Set([
  "event.name",
  "event.kind",
  "conversation.id",
  "input_token_count",
  "cached_token_count",
  "cache_write_token_count",
  "output_token_count",
  "reasoning_token_count",
  "duration_ms",
  "error.message",
  "ttft_ms",
  "success"
]);
var list = (value) => Array.isArray(value) ? value : [];
function count(value) {
  if (typeof value === "string" && /^\d{1,16}$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function telemetryRecord(log, allowed) {
  const fields = /* @__PURE__ */ new Map();
  for (const item of list(log?.attributes)) {
    if (!keys.has(item?.key)) continue;
    if (fields.has(item.key)) return;
    fields.set(item.key, item.key === "error.message" ? true : item.value?.stringValue ?? item.value?.intValue);
  }
  const identity = fields.get("conversation.id");
  const threadId = typeof identity === "string" && identity.length === 36 ? identity.toLowerCase() : null;
  if (!["codex.sse_event", "codex.websocket_request", "codex.turn_ttft"].includes(fields.get("event.name"))) return;
  if (!threadId || !codexThreadId.test(threadId)) return;
  if (allowed && !allowed.has(threadId)) return;
  const timestamp = [log.timeUnixNano, log.observedTimeUnixNano].find((value) => typeof value === "string" && /^[1-9]\d{0,19}$/.test(value));
  if (timestamp) return { threadId, fields, timestamp };
}
function completion({ fields, threadId, timestamp }) {
  if (fields.get("event.name") !== "codex.sse_event" || fields.get("event.kind") !== "response.completed") return;
  const totalInput = count(fields.get("input_token_count"));
  const cacheRead = count(fields.get("cached_token_count"));
  if (totalInput === null || cacheRead === null || cacheRead > totalInput) return;
  const totalOutput = count(fields.get("output_token_count"));
  const reasoning = count(fields.get("reasoning_token_count"));
  if (totalOutput !== null && reasoning !== null && reasoning > totalOutput) return;
  return {
    threadId,
    observedAtUnixNano: timestamp,
    totalInput,
    cacheRead,
    cacheWrite: count(fields.get("cache_write_token_count")),
    totalOutput,
    reasoning,
    lastRequestHit: totalInput ? cacheRead / totalInput : null,
    tps: null,
    ...count(fields.get("ttft_ms")) !== null && { ttft: count(fields.get("ttft_ms")) }
  };
}
function observeResponse(clock, { fields, timestamp }, sample) {
  const at = BigInt(timestamp);
  if (at <= clock.last) {
    clock.start = clock.end = clock.socketSent = clock.firstOutput = null;
    return;
  }
  if (at - clock.last > 900000000000n) {
    clock.open = 0;
    clock.start = clock.end = clock.socketSent = clock.firstOutput = null;
  }
  clock.last = at;
  const name = fields.get("event.name");
  if (name === "codex.websocket_request") {
    clock.start = clock.end = clock.firstOutput = null;
    clock.open = 0;
    clock.socketSent = !fields.has("error.message") && fields.get("success") === "true" ? at : null;
    return;
  }
  if (name === "codex.turn_ttft") {
    if (clock.socketSent != null) clock.firstOutput = at;
    return;
  }
  const kind = fields.get("event.kind");
  if (fields.has("error.message") || kind === "response.failed" || kind === "response.incomplete") {
    clock.start = clock.end = clock.socketSent = clock.firstOutput = null;
    if (kind === "response.failed" || kind === "response.incomplete") clock.open = Math.max(0, clock.open - 1);
    return;
  }
  if (kind === "response.completed" && clock.socketSent != null) {
    const sent = clock.socketSent, first = clock.firstOutput;
    clock.socketSent = clock.firstOutput = null;
    const ttft = count(fields.get("ttft_ms"));
    if (sample && first != null && ttft !== null && Math.abs(Number(first - sent) / 1e6 - ttft) <= 250)
      return { seconds: Number(at - first) / 1e9, basis: "first-output-window" };
    return;
  }
  if (kind === "response.created") {
    clock.socketSent = clock.firstOutput = null;
    clock.start = clock.open === 0 ? at : null;
    clock.end = null;
    clock.open++;
  } else if (kind === "response.completed" && count(fields.get("duration_ms")) !== null && !fields.has("input_token_count")) {
    clock.end = clock.open === 1 ? at : null;
    clock.open = Math.max(0, clock.open - 1);
  } else if (kind === "response.completed") {
    const { start, end } = clock;
    clock.start = clock.end = null;
    if (!sample || clock.open || start == null || end == null || at - end > 1000000000n) return;
    return { seconds: Number(end - start) / 1e9, basis: "response-window" };
  }
}
function createCodexThreadMetrics(threadIds, { allExported = false } = {}) {
  if (!allExported && (!Array.isArray(threadIds) || !threadIds.length || threadIds.length > 16 || threadIds.some((id) => typeof id !== "string" || !codexThreadId.test(id))))
    throw new Error("Expected 1 to 16 Codex thread UUIDs");
  const allowed = allExported ? null : new Set(threadIds.map((id) => id.toLowerCase()));
  const latest = /* @__PURE__ */ new Map();
  const clocks = /* @__PURE__ */ new Map();
  return {
    ingest(payload) {
      const changed = /* @__PURE__ */ new Map();
      for (const resource of list(payload?.resourceLogs)) {
        for (const scope of list(resource?.scopeLogs)) {
          for (const record of list(scope?.logRecords)) {
            const event = telemetryRecord(record, allowed);
            if (!event) continue;
            const id = event.threadId;
            const clock = clocks.get(id) || { last: 0n, open: 0, start: null, end: null };
            clocks.delete(id);
            clocks.set(id, clock);
            if (clocks.size > 128) {
              const oldest = clocks.keys().next().value;
              clocks.delete(oldest);
              latest.delete(oldest);
            }
            const sample = completion(event);
            const window = observeResponse(clock, event, sample);
            if (!sample) continue;
            if (window && window.seconds >= 0.5 && window.seconds <= 900 && sample.totalOutput > 0) {
              sample.tps = sample.totalOutput / window.seconds;
              sample.tpsBasis = window.basis;
            }
            const prior = latest.get(sample.threadId);
            if (prior && BigInt(prior.observedAtUnixNano) >= BigInt(sample.observedAtUnixNano)) continue;
            if (allExported && sample.tps == null && prior?.tps != null) {
              sample.tps = prior.tps;
              sample.tpsBasis = prior.tpsBasis;
              sample.tpsObservedAt = prior.tpsObservedAt ?? Number(BigInt(prior.observedAtUnixNano) / 1000000n);
            }
            latest.set(sample.threadId, Object.freeze(sample));
            changed.set(sample.threadId, sample);
          }
        }
      }
      return [...changed.values()];
    },
    latest: (id) => typeof id === "string" ? latest.get(id.toLowerCase()) ?? null : null
  };
}
function readCodexSnapshot(store, id) {
  const saved = readExport(store, snapshotDirectory(store, "codex", null, id));
  if (saved?.schema !== 1 || typeof saved.order !== "string" || !/^[1-9]\d{0,19}$/.test(saved.order) || !Number.isSafeInteger(saved.totalInput) || saved.totalInput < 0 || !Number.isSafeInteger(saved.cacheRead) || saved.cacheRead < 0 || saved.cacheRead > saved.totalInput) return null;
  const observedAt = Number(BigInt(saved.order) / 1000000n);
  const speed = Number.isFinite(saved.tps) && saved.tps > 0 && Number.isSafeInteger(saved.tpsObservedAt) && saved.tpsObservedAt >= 0 && saved.tpsObservedAt <= observedAt;
  return {
    order: saved.order,
    observedAt,
    lastRequestHit: saved.totalInput ? saved.cacheRead / saved.totalInput : null,
    current: { input: saved.totalInput, cached: saved.cacheRead, output: count(saved.totalOutput) },
    ...count(saved.ttft) !== null && { ttft: count(saved.ttft) },
    tpsBasis: speed && saved.tpsBasis === "first-output-window" ? "first-output-window" : "response-window",
    tps: speed ? saved.tps : null,
    tpsObservedAt: speed ? saved.tpsObservedAt : null
  };
}
function captureCodexSnapshot(store, sample) {
  const dir = snapshotDirectory(store, "codex", null, sample.threadId);
  const previous = readCodexSnapshot(store, sample.threadId);
  const order = sample.observedAtUnixNano;
  if (!dir || previous && BigInt(previous.order) >= BigInt(order)) return false;
  const at = Number(BigInt(order) / 1000000n);
  return writeExport(store, dir, order.padStart(20, "0"), {
    schema: 1,
    order,
    totalInput: sample.totalInput,
    cacheRead: sample.cacheRead,
    totalOutput: count(sample.totalOutput),
    ...count(sample.ttft) !== null && { ttft: count(sample.ttft) },
    tps: sample.tps ?? previous?.tps ?? null,
    tpsBasis: sample.tpsBasis ?? previous?.tpsBasis,
    tpsObservedAt: sample.tps != null ? sample.tpsObservedAt ?? at : previous?.tpsObservedAt ?? null
  });
}

// lib/metrics-core/codex-receiver.mjs
import { createServer } from "node:http";
var bodyLimit = 2 * 1024 * 1024;
function createCodexMetricsReceiver(threadIds, onSample, options) {
  const metrics = createCodexThreadMetrics(typeof threadIds === "string" ? threadIds.split(",") : threadIds, options);
  const outstanding = /* @__PURE__ */ new Map();
  const server = createServer({ requestTimeout: 1e4, headersTimeout: 1e4 }, async (req, res) => {
    const reply = (status, body = "") => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(body);
    };
    if (req.headers.host !== "127.0.0.1:" + server.address()?.port || req.headers.origin) return reply(403);
    if (req.method !== "POST" || req.url !== "/v1/logs") return reply(404);
    if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json" || req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") return reply(415);
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > bodyLimit) return reply(413);
        chunks.push(chunk);
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!Array.isArray(payload?.resourceLogs)) return reply(400);
      for (const sample of metrics.ingest(payload)) outstanding.set(sample.threadId, sample);
      try {
        for (const [id, sample] of outstanding) {
          onSample(sample);
          outstanding.delete(id);
        }
      } catch {
        while (outstanding.size > 128) outstanding.delete(outstanding.keys().next().value);
        return reply(503);
      }
      reply(200, "{}");
    } catch {
      if (!res.headersSent) reply(400);
    }
  });
  server.maxConnections = 8;
  return {
    listen(port = 0) {
      return new Promise((resolvePort, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolvePort("http://127.0.0.1:" + server.address().port + "/v1/logs");
        });
      });
    },
    close: () => new Promise((resolveClose) => {
      server.close(resolveClose);
      server.closeAllConnections();
    })
  };
}

// scripts/codex-otlp-metrics.mjs
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const storeMode = args[0] === "--store";
  if (storeMode) args.shift();
  const [id, port = "0", ...extra] = args;
  try {
    if (storeMode && (!id || !isAbsolute2(id)) || extra.length || !/^\d{1,5}$/.test(port) || Number(port) > 65535)
      throw new Error("Usage: codex-otlp-metrics.mjs (--store ABSOLUTE_DIRECTORY | THREAD_UUID[,THREAD_UUID...]) [PORT]");
    if (storeMode) prepareExportStore(id);
    const receiver = storeMode ? createCodexMetricsReceiver(null, (sample) => captureCodexSnapshot(id, sample), { allExported: true }) : createCodexMetricsReceiver(id, (sample) => console.log(JSON.stringify(sample)));
    console.error(await receiver.listen(Number(port)));
    for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void receiver.close());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
export {
  createCodexMetricsReceiver
};
