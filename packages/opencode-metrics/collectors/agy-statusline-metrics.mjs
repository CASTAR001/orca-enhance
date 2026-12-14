// scripts/agy-statusline-metrics.mjs
import { spawn } from "node:child_process";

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
function snapshotDirectory(store2, harness, cwd, id) {
  if (!isAbsolute(store2)) throw Error("Use an absolute path to a private metrics directory.");
  if (harness === "codex") {
    if (typeof id !== "string" || !codexThreadId.test(id)) return;
    return join(store2, createHash("sha256").update(JSON.stringify(["codex", id.toLowerCase()])).digest("hex"));
  }
  if (harness !== "antigravity" || !sessionId(id) || typeof cwd !== "string" || !posix.isAbsolute(cwd) && !win322.isAbsolute(cwd)) return;
  const canonical = directoryKey(cwd);
  const key = createHash("sha256").update(JSON.stringify(["antigravity", canonical, id])).digest("hex");
  return join(store2, key);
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
function readExport(store2, dir) {
  if (!dir) return null;
  try {
    if (!privateDirectory(store2) || !privateDirectory(dir)) return null;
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
function prepareExportStore(store2) {
  if (!isAbsolute(store2)) throw Error("Use an absolute path to a private metrics directory.");
  mkdirSync(store2, { recursive: true, mode: 448 });
  if (!privateDirectory(store2)) throw Error("Use a dedicated private metrics directory.");
}
function writeExport(store2, dir, order, value) {
  prepareExportStore(store2);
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

// lib/metrics-core/agy-statusline.mjs
var count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : null;
var totals = (input, output) => ({ input: count(input), cached: null, output: count(output) });
var certainHit = (n) => n.cacheRead === 0 && (n.input > 0 || n.cacheWrite > 0) ? 0 : null;
var percentage = (n) => Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
var safeModel = (id) => typeof id === "string" && id.length <= 160 && !new RegExp("\\p{C}", "u").test(id) ? id : null;
var speedBasis = "working-counter-window";
function restoredSpeed(saved) {
  const measured = count(saved.tpsObservedAt) !== null && saved.tpsObservedAt <= saved.observedAt;
  const speed = measured && saved.tpsBasis === speedBasis && Number.isFinite(saved.tps) && saved.tps > 0 ? { tps: saved.tps, tpsBasis: speedBasis, tpsObservedAt: saved.tpsObservedAt } : { tps: null };
  const w = saved.rateWindow;
  if (w && count(w.at) !== null && w.at <= saved.observedAt && count(w.total) !== null && count(w.seen) !== null && w.seen >= w.total)
    speed.rateWindow = { at: w.at, total: w.total, seen: w.seen };
  return speed;
}
function observeSpeed(metric, previous, input, now) {
  if (!metric.model || metric.model !== previous?.model) previous = null;
  if (previous?.tps != null)
    Object.assign(metric, { tps: previous.tps, tpsBasis: speedBasis, tpsObservedAt: previous.tpsObservedAt });
  const total = count(input.context_window?.total_output_tokens);
  const working = input.agent_state === "working";
  if (total === null || !metric.model || !working && input.agent_state !== "idle") return;
  const w = previous?.rateWindow;
  const elapsed = w ? now - w.at : 0;
  if (w && total >= w.seen && elapsed >= 0 && elapsed <= 12e4) {
    if (total > w.total && elapsed >= 500) {
      metric.tps = (total - w.total) * 1e3 / elapsed;
      metric.tpsBasis = speedBasis;
      metric.tpsObservedAt = now;
    } else {
      if (working) metric.rateWindow = { ...w, seen: total };
      return;
    }
  }
  if (working) metric.rateWindow = { at: now, total, seen: total };
}
function readAgySnapshot(store2, cwd, id) {
  const saved = readExport(store2, snapshotDirectory(store2, "antigravity", cwd, id));
  if (saved?.schema !== 1 || !Number.isSafeInteger(saved.observedAt)) return null;
  const counts = saved.counts;
  if (!counts || !["input", "output", "cacheRead", "cacheWrite"].every((k) => counts[k] === null || count(counts[k]) !== null)) return null;
  return {
    schema: 1,
    model: safeModel(saved.model),
    counts: { input: counts.input, output: counts.output, cacheRead: counts.cacheRead, cacheWrite: counts.cacheWrite },
    total: totals(saved.total?.input, saved.total?.output),
    contextUsedPercent: percentage(saved.contextUsedPercent),
    lastRequestHit: certainHit(counts),
    sessionHit: null,
    ...restoredSpeed(saved),
    observedAt: saved.observedAt
  };
}
function attributed(input) {
  return input?.product === "antigravity" && sessionId(input.conversation_id) && (input.session_id == null || input.session_id === input.conversation_id);
}
function projectAgyStatusLine(input) {
  if (!attributed(input)) return null;
  const window = input.context_window, usage = window?.current_usage;
  const counts = {
    input: count(usage?.input_tokens),
    output: count(usage?.output_tokens),
    cacheRead: count(usage?.cache_read_input_tokens),
    cacheWrite: count(usage?.cache_creation_input_tokens)
  };
  if (Object.values(counts).every((n) => n === null) && count(window?.total_output_tokens) === null) return null;
  const model = input.model?.id;
  const capacity = count(window.context_window_size);
  const pct = window.used_percentage;
  return {
    schema: 1,
    model: safeModel(model),
    counts,
    total: totals(window.total_input_tokens, window.total_output_tokens),
    contextUsedPercent: capacity > 0 ? percentage(pct) : null,
    // The statusLine contract names the counters but does not specify input/cache overlap.
    // Zero cache reads on a nonempty input is conclusive under either interpretation.
    lastRequestHit: certainHit(counts),
    sessionHit: null,
    tps: null
  };
}
function captureAgyStatusLine(store2, input, observedAt = Date.now()) {
  if (!attributed(input) || !Number.isSafeInteger(observedAt) || observedAt < 0) return false;
  const dir = snapshotDirectory(store2, "antigravity", input.cwd, input.conversation_id);
  if (!dir) return false;
  const previous = readAgySnapshot(store2, input.cwd, input.conversation_id);
  if (previous && previous.observedAt >= observedAt) return false;
  let metric = projectAgyStatusLine(input);
  if (metric) observeSpeed(metric, previous, input, observedAt);
  else if (previous?.rateWindow) {
    const { rateWindow, observedAt: priorAt, ...last } = previous;
    metric = last;
  } else return false;
  if (previous) {
    const { observedAt: priorAt, ...prior } = previous;
    if (JSON.stringify(prior) === JSON.stringify(metric)) return false;
  }
  return writeExport(store2, dir, String(observedAt).padStart(16, "0"), { ...metric, observedAt });
}

// scripts/agy-statusline-metrics.mjs
var [action, store, ...args] = process.argv.slice(2);
if (action === "read" && store && args.length === 2) {
  console.log(JSON.stringify(readAgySnapshot(store, args[0], args[1])));
} else if (action === "capture" && store && args[0] === "--" && args[1]) {
  const began = Date.now();
  const renderer = spawn(args[1], args.slice(2), { stdio: ["pipe", "inherit", "inherit"], windowsHide: true });
  const finished = new Promise((resolve) => {
    renderer.on("error", () => resolve(1));
    renderer.on("close", (code) => resolve(code ?? 1));
  });
  renderer.stdin.on("error", (error) => {
    if (error.code !== "EPIPE") process.stderr.write("Status line input unavailable.\n");
  });
  let chunks = [], size = 0;
  process.stdin.on("data", (bytes) => {
    size += bytes.length;
    if (size <= 1024 * 1024) chunks.push(bytes);
    else chunks = [];
  });
  process.stdin.pipe(renderer.stdin);
  process.stdin.on("end", () => {
    if (!chunks.length) return;
    try {
      captureAgyStatusLine(store, JSON.parse(Buffer.concat(chunks)), began);
    } catch {
    }
  });
  process.exitCode = await finished;
} else {
  process.stderr.write("Usage: capture PRIVATE_DIR -- PROGRAM [ARGS...] | read PRIVATE_DIR WORKSPACE CONVERSATION_ID\n");
  process.exitCode = 2;
}
