// lib/metrics-core/codex-local-usage.mjs
import { closeSync as closeSync2, constants as constants2, fstatSync, lstatSync as lstatSync3, openSync as openSync2, readSync as readSync2, realpathSync as realpathSync2 } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute as isAbsolute2, join as join3, toNamespacedPath as toNamespacedPath2 } from "node:path";

// lib/metrics-core/codex-rollout.mjs
import { closeSync, constants, lstatSync as lstatSync2, openSync, readSync } from "node:fs";
import { isAbsolute, join as join2, relative as relative2, sep, toNamespacedPath } from "node:path";
import { pathToFileURL } from "node:url";

// lib/metrics-core/local-entries.mjs
import { lstatSync, realpathSync, watch } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

// lib/metrics-core/identity.mjs
import { win32 } from "node:path";
function directoryKey(path) {
  return /^[a-z]:[\\/]|^\\\\/i.test(path) ? win32.normalize(path).toLowerCase() : path;
}
var sessionKey = (scope, id) => JSON.stringify([scope.workspaceId, directoryKey(scope.directory), scope.harness, scope.runtime || "", id]);
function statusWorkspaceIds(event) {
  return [...new Set([event?.workspaceListId, event?.workspaceId].filter((id) => typeof id === "string" && id))];
}

// lib/metrics-core/local-entries.mjs
var canonical = (p) => directoryKey(realpathSync(p));
var insideHome = (p, home) => directoryKey(join(canonical(home), relative(home, p))) === canonical(p);
function watchLocalEntries(files, home, onChange) {
  const handles = /* @__PURE__ */ new Map();
  let timer, closed = false, expected = 0;
  function attach() {
    const wanted = /* @__PURE__ */ new Map();
    const entries = typeof files === "function" ? files(schedule) : files;
    for (const file of entries) {
      try {
        const stat = lstatSync(file);
        if (stat.isFile() && insideHome(file, home)) wanted.set(file, { stat });
      } catch {
      }
      let dir = dirname(file), child = basename(file);
      while (true) {
        try {
          const stat = lstatSync(dir);
          if (stat.isDirectory() && insideHome(dir, home)) {
            if (!wanted.has(dir)) wanted.set(dir, { stat, names: /* @__PURE__ */ new Set() });
            wanted.get(dir).names.add(child);
          }
          break;
        } catch {
        }
        if (dir === home || dir === dirname(dir)) break;
        child = basename(dir);
        dir = dirname(dir);
      }
    }
    expected = wanted.size;
    for (const [path, entry] of handles) {
      const next = wanted.get(path);
      if (!next || entry.stat.dev !== next.stat.dev || entry.stat.ino !== next.stat.ino) {
        entry.handle.close();
        handles.delete(path);
      }
    }
    for (const [path, target] of wanted) {
      const existing = handles.get(path);
      if (existing) {
        existing.names = target.names;
        continue;
      }
      try {
        const handle = watch(path, { persistent: false }, (_, name) => {
          if (!target.names || !name || target.names.has(name)) schedule();
        });
        target.handle = handle;
        handles.set(path, target);
        handle.on("error", () => {
          if (handles.get(path) !== target) return;
          handle.close();
          handles.delete(path);
          schedule();
        });
      } catch {
      }
    }
  }
  function schedule() {
    if (timer || closed) return;
    timer = setTimeout(() => {
      timer = void 0;
      attach();
      onChange();
    }, 750);
  }
  attach();
  if (handles.size) schedule();
  const stop2 = () => {
    closed = true;
    clearTimeout(timer);
    for (const { handle } of handles.values()) handle.close();
  };
  stop2.status = () => closed || !handles.size ? "manual" : handles.size < expected ? "partial" : "watching";
  return stop2;
}

// lib/metrics-core/codex-rollout.mjs
var v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
var createdAt = (id) => parseInt(id.replaceAll("-", "").slice(0, 12), 16);
function rolloutPaths(home, id, rollout = id) {
  if (!v7.test(rollout) || !v7.test(id)) return [];
  const date = new Date(createdAt(rollout));
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 6e4);
  const suffix = rollout === id ? id : id + "_" + rollout;
  const names = [local, date].map((d) => {
    const ts = d.toISOString().slice(0, 19);
    return join2(home, "sessions", ...ts.slice(0, 10).split("-"), "rollout-" + ts.replaceAll(":", "-") + "-" + suffix + ".jsonl");
  });
  return [...new Set(names)];
}
var statOf = (path) => lstatSync2(path, { throwIfNoEntry: false });
function usesWal(index) {
  const fd = openSync(index, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const versions = Buffer.alloc(2);
    return readSync(fd, versions, 0, 2, 18) === 2 && versions[0] === 2 && versions[1] === 2;
  } finally {
    closeSync(fd);
  }
}
function currentRollout(home, id) {
  if (!v7.test(id) || !home || !isAbsolute(home)) return { files: [] };
  id = id.toLowerCase();
  const index = join2(home, "state_5.sqlite");
  const signals = [index, index + "-wal"];
  const unavailable = { files: [], signals, unavailable: true };
  let db;
  try {
    const stat = statOf(index);
    if (!stat) return { files: rolloutPaths(home, id), signals, legacyOnly: true };
    if (!stat.isFile() || !insideHome(index, home)) return unavailable;
    const wal = statOf(index + "-wal"), shm = statOf(index + "-shm"), journal = statOf(index + "-journal");
    if ([wal, shm, journal].some((s) => s && !s.isFile())) return unavailable;
    if (wal && !shm) return { ...unavailable, retry: true };
    const closedWal = !wal && !journal && usesWal(index);
    const source = closedWal ? pathToFileURL(index).href + "?mode=ro&immutable=1" : index;
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    db = new DatabaseSync(source, { readOnly: true, allowExtension: false });
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=20");
    const row = db.prepare("SELECT rollout_path, archived FROM threads WHERE id = ?").get(id);
    const path = row?.rollout_path;
    if (closedWal) {
      const after = statOf(index);
      if (!after || stat.ino !== after.ino || stat.mtimeMs !== after.mtimeMs || statOf(index + "-wal") || statOf(index + "-journal"))
        return { ...unavailable, retry: true };
    }
    if (!row) return { ...unavailable, missing: true };
    if (row.archived !== 0 || typeof path !== "string" || !isAbsolute(path)) return unavailable;
    const name = relative2(toNamespacedPath(join2(home, "sessions")), toNamespacedPath(path)).split(sep).join("/");
    const match = /^(\d{4})\/(\d{2})\/(\d{2})\/rollout-\1-\2-\3T\d{2}-\d{2}-\d{2}-([a-f0-9-]+)(?:_([a-f0-9-]+))?\.jsonl$/.exec(name);
    if (!match || match[4] !== id || match[5] && !v7.test(match[5])) return unavailable;
    return { files: [join2(home, "sessions", name)], signals, revertedAt: match[5] && createdAt(match[5]) };
  } catch (error) {
    return { ...unavailable, retry: error.errcode === 5 || error.errcode === 6 };
  } finally {
    db?.close();
  }
}

// lib/metrics-core/codex-snapshots.mjs
import { createHash } from "node:crypto";
var key = "metrics.codex.completed.v1";
var maximum = 32;
var integer = (n) => Number.isSafeInteger(n) && n >= 0;
var validCounts = (row) => row && integer(row.input) && row.input > 0 && integer(row.cached) && row.cached <= row.input && (row.output === null || integer(row.output));
var fields = (value, keys2) => value && Object.keys(value).every((k) => keys2.includes(k));
var counts = (row) => validCounts(row) && fields(row, ["input", "cached", "output"]);
var ratio = (row) => row ? row.cached / row.input : null;
var historyLimit = 32;
var hit = (n) => Number.isFinite(n) && n >= 0 && n <= 1;
function validHistory(rows, record, cursor) {
  return integer(cursor) && cursor <= record.offset && Array.isArray(rows) && rows.length > 0 && rows.length <= historyLimit && rows[0]?.[0] === record.at && rows.every((row, i) => Array.isArray(row) && row.length === 4 && integer(row[0]) && row[0] > 0 && (!i || row[0] < rows[i - 1][0]) && hit(row[1]) && (row[2] === null || hit(row[2])) && (row[3] === null || Number.isFinite(row[3]) && row[3] > 0));
}
function valid(record) {
  if (!fields(record, ["offset", "boundary", "at", "usage", "finished", "total", "context", "size", "mtime"])) return false;
  const { offset, boundary, at, usage, finished, total, context, size, mtime } = record;
  if (![offset, boundary, at, total, size].every(integer) || !offset || offset >= boundary || boundary > size || !Number.isFinite(mtime)) return false;
  if (!fields(usage, ["observedAt", "lastRequestHit", "sessionHit", "current", "total"]) || !integer(usage.observedAt) || !counts(usage.current) || usage.total !== null && !counts(usage.total) || usage.lastRequestHit !== ratio(usage.current) || usage.sessionHit !== ratio(usage.total)) return false;
  if (context !== void 0 && !(fields(context, ["used", "limit", "at"]) && integer(context.used) && integer(context.limit) && context.limit > 0 && integer(context.at))) return false;
  return fields(finished, ["tps", "tpsStartedAt", "tpsObservedAt", "tpsBasis", "ttft"]) && finished.tpsBasis === "turn-average" && finished.tpsObservedAt === at && Number.isFinite(finished.tpsStartedAt) && finished.tpsStartedAt < at && Number.isFinite(finished.tps) && finished.tps > 0 && (finished.ttft === void 0 || integer(finished.ttft));
}
function snapshotKey(path, directory, stat) {
  return createHash("sha256").update(JSON.stringify([path, directory, stat.dev, stat.ino, stat.birthtimeMs])).digest("hex");
}
function createCodexSnapshots(storage) {
  const entries = /* @__PURE__ */ new Map();
  let writing, dirty = false, failed = false, loaded = false;
  const ready = Promise.resolve().then(() => storage.get(key)).then((raw) => {
    loaded = true;
    if (!raw) return;
    const rows = JSON.parse(raw);
    if (!Array.isArray(rows)) throw Error("invalid snapshot");
    for (const row of rows.slice(-maximum)) {
      if (!Array.isArray(row) || typeof row[0] !== "string" || !/^[a-f0-9]{64}$/.test(row[0]) || !valid(row[1])) continue;
      const [, record, history, cursor] = row;
      entries.set(row[0], validHistory(history, record, cursor) ? [record, history, cursor] : [record]);
    }
  }).catch(() => {
    failed = true;
  });
  async function flush() {
    while (dirty) {
      dirty = false;
      try {
        await storage.set(key, JSON.stringify(Array.from(entries, ([id, data]) => [id, ...data])));
        failed = false;
      } catch {
        failed = true;
      }
    }
    writing = void 0;
  }
  return {
    ready,
    failed: () => failed,
    settled: () => writing,
    get: (id) => entries.get(id),
    save(id, checkpoint, stat, history, cursor) {
      const record = { ...checkpoint, size: stat.size, mtime: stat.mtimeMs };
      if (!loaded || !valid(record) || !validHistory(history, record, cursor)) return;
      const [old, rows, position] = entries.get(id) || [];
      if (old?.at === record.at && old.boundary === record.boundary && old.offset === record.offset && cursor === position && JSON.stringify(rows) === JSON.stringify(history) && JSON.stringify(old.usage) === JSON.stringify(record.usage) && JSON.stringify(old.finished) === JSON.stringify(record.finished) && JSON.stringify(old.context) === JSON.stringify(record.context)) return;
      entries.delete(id);
      entries.set(id, [record, history, cursor]);
      if (entries.size > maximum) entries.delete(entries.keys().next().value);
      dirty = true;
      writing ??= Promise.resolve().then(flush);
    }
  };
}

// lib/metrics-core/codex-local-usage.mjs
var tailLimit = 1024 * 1024;
var recoveryLimit = 8 * tailLimit;
var cache = /* @__PURE__ */ new Map();
var eventPrefix = /^\s*\{\s*"timestamp"\s*:\s*"[^"]+"\s*,\s*(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"event_msg"\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"(token_count|task_started|task_complete|turn_aborted|context_compacted)"/;
var cwdField = /,"cwd":("(?:[^"\\]|\\.)*")/;
function codexHome() {
  const root = process.env.CODEX_HOME || join3(homedir(), ".codex");
  try {
    return isAbsolute2(root) ? realpathSync2(root) : root;
  } catch {
    return root;
  }
}
function bytes(fd, pos, length) {
  const buf = Buffer.allocUnsafe(length);
  return buf.subarray(0, readSync2(fd, buf, 0, length, pos));
}
function ownsSession(fd, id, directory, limit2 = 8192) {
  const prefix = bytes(fd, 0, Math.min(limit2, 8192)).toString("utf8").split("\n", 1)[0];
  const match = cwdField.exec(prefix);
  if (!match) return false;
  try {
    const meta = JSON.parse(prefix.slice(0, match.index + match[0].length) + "}}");
    return meta.type === "session_meta" && meta.payload.id === id && typeof meta.payload.cwd === "string" && directoryKey(toNamespacedPath2(meta.payload.cwd)) === directoryKey(toNamespacedPath2(directory));
  } catch {
    return false;
  }
}
function fraction(usage) {
  const input = usage?.input_tokens, cached = usage?.cached_input_tokens;
  if (Number.isSafeInteger(input) && input > 0 && Number.isSafeInteger(cached) && cached >= 0 && cached <= input)
    return cached / input;
  return null;
}
function speed(output, ms, at, basis) {
  if (Number.isSafeInteger(output) && output > 0 && Number.isFinite(ms) && ms >= 500)
    return { tps: output * 1e3 / ms, tpsStartedAt: at - ms, tpsObservedAt: at, tpsBasis: basis };
}
function applyUsage(state, info, at) {
  const last = info?.last_token_usage, total = info?.total_token_usage;
  const used = last?.total_tokens, limit2 = info?.model_context_window;
  const prior = state.usage;
  const unchanged = prior?.total && prior.total.input === total?.input_tokens && prior.total.cached === total.cached_input_tokens && prior.total.output === total.output_tokens && prior.current.input === last?.input_tokens && prior.current.cached === last.cached_input_tokens && prior.current.output === last.output_tokens;
  state.context = Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(limit2) && limit2 > 0 ? { used, limit: limit2, at: unchanged && state.context?.used === used && state.context.limit === limit2 ? state.context.at : at } : void 0;
  const hit2 = fraction(last);
  if (hit2 !== null && !unchanged) {
    const counts2 = (usage) => ({
      input: usage.input_tokens,
      cached: usage.cached_input_tokens,
      output: Number.isSafeInteger(usage.output_tokens) && usage.output_tokens >= 0 ? usage.output_tokens : null
    });
    state.usage = {
      lastRequestHit: hit2,
      sessionHit: fraction(total),
      observedAt: at,
      current: counts2(last),
      total: fraction(total) === null ? null : counts2(total)
    };
    if (state.turn) state.turn.usage = state.usage;
  }
  const output = total?.output_tokens, step = last?.output_tokens;
  if (!Number.isSafeInteger(output) || !Number.isSafeInteger(step) || step < 0 || step > output) return;
  const before = state.total;
  if (output === before) return;
  const active = state.turn;
  if (before != null && output < before) {
    state.turn = state.live = void 0;
    state.intervalAt = void 0;
  } else if (active) {
    active.base ??= output - step;
    active.output = output - active.base;
    state.live = speed(active.output, at - active.start, at, "turn-progress");
  } else if (state.intervalAt && output - before === step) {
    state.live = speed(step, at - state.intervalAt, at, "request-interval");
  }
  state.total = output;
  state.intervalAt = at;
}
function mergeRows(newer = [], older = []) {
  const rows = /* @__PURE__ */ new Map();
  for (const row of [...older, ...newer]) rows.set(row[0], row);
  return [...rows.values()].sort((a, b) => b[0] - a[0]).slice(0, historyLimit);
}
function readEvents(buf, start, state) {
  let pos = start === 0 ? 0 : buf.indexOf(10) + 1;
  if (start && !pos) return;
  for (let end; (end = buf.indexOf(10, pos)) >= 0; pos = end + 1) {
    const line = buf.subarray(pos, end);
    const header = line.subarray(0, 256).toString("utf8");
    const kind = eventPrefix.exec(header)?.[1];
    if (!kind) continue;
    const at = Date.parse(/"timestamp"\s*:\s*"([^"]+)"/.exec(header)?.[1]);
    if (!Number.isFinite(at) || at <= 0) continue;
    if (kind === "context_compacted") {
      state.context = void 0;
      continue;
    }
    if (kind === "token_count") {
      if (line.length > 65536) continue;
      try {
        const event = JSON.parse(line);
        if (event.type === "event_msg" && event.payload?.type === kind && event.payload.info)
          applyUsage(state, event.payload.info, at);
      } catch {
      }
      continue;
    }
    const identity = header.split(',"last_agent_message":', 1)[0];
    const id = /"turn_id"\s*:\s*"([\w-]+)"/.exec(identity)?.[1];
    if (kind === "task_started") {
      state.oldest ??= start + pos;
      state.turn = id ? { id, start: at, base: state.total } : void 0;
    } else {
      if (kind === "task_complete" && id && state.turn?.id === id) {
        const suffix = line.subarray(Math.max(0, line.length - 200)).toString("utf8");
        const duration = /,"duration_ms":(\d+)(?:,"time_to_first_token_ms":(\d+|null))?\}\}\s*$/.exec(suffix);
        const ms = duration ? Number(duration[1]) : at - state.turn.start;
        const measured = speed(state.turn.output, ms, at, "turn-average");
        const usage = state.turn.usage;
        if (usage) {
          state.history = mergeRows([[at, usage.lastRequestHit, usage.sessionHit, measured?.tps ?? null]], state.history);
        }
        if (measured) {
          const first = Number(duration?.[2]);
          if (Number.isSafeInteger(first) && first >= 0 && first <= ms) measured.ttft = first;
          state.finished = measured;
          if (usage) state.checkpoint = {
            offset: start + pos,
            boundary: start + end + 1,
            at,
            usage,
            context: state.context,
            finished: measured,
            total: state.total
          };
        }
      } else if (kind === "task_complete") {
        if (state.oldest == null) state.splitEnd ??= start + end + 1;
        if (state.live?.tpsBasis === "request-interval") state.finished = state.live;
      }
      state.turn = void 0;
    }
    state.live = state.intervalAt = void 0;
  }
}
function historyBase(fd, size) {
  const header = bytes(fd, 0, Math.min(size, 256 * 1024));
  const end = header.indexOf(10);
  if (end < 0) return;
  const match = /,"history_base":\{"thread_id":"([a-f0-9-]+)","end_ordinal_exclusive":(\d+),"end_byte_offset":(\d+)\}/.exec(header.toString("utf8", 0, end));
  if (match) return { rollout: match[1], ordinal: Number(match[2]), offset: Number(match[3]) };
}
function withRollout(path, home, read) {
  let fd;
  try {
    if (!insideHome(path, home) || !lstatSync3(path).isFile()) return;
    fd = openSync2(path, constants2.O_RDONLY | (constants2.O_NOFOLLOW || 0) | (constants2.O_NONBLOCK || 0));
    const stat = fstatSync(fd);
    if (stat.isFile()) return read(fd, stat);
  } catch {
  } finally {
    if (fd !== void 0) closeSync2(fd);
  }
}
function retainedState(base, home, id, directory) {
  let remaining = recoveryLimit;
  const visited = /* @__PURE__ */ new Set();
  while (base && remaining > 0 && visited.size < 16 && !visited.has(base.rollout)) {
    if (!Number.isSafeInteger(base.offset) || base.offset <= 0 || !Number.isSafeInteger(base.ordinal)) break;
    visited.add(base.rollout);
    let segment;
    for (const path of rolloutPaths(home, id, base.rollout)) {
      segment = withRollout(path, home, (fd, stat) => {
        if (base.offset > stat.size || !ownsSession(fd, id, directory, base.offset)) return;
        const { state, length, ordinal, limited } = recent(fd, base.offset, 0, {}, remaining);
        remaining -= length;
        if (ordinal !== base.ordinal - 1) return limited ? { state: { limited } } : void 0;
        const { usage, finished, total, context, history } = state;
        if (usage || finished || limited) return { state: { usage, finished, total, context, history, limited } };
        return { base: historyBase(fd, base.offset) };
      });
      if (segment) break;
    }
    if (segment?.state) return segment.state;
    base = segment?.base;
  }
  return {};
}
function verifiedSnapshot(fd, stat, saved) {
  if (!saved || stat.size < saved.size || stat.size === saved.size && stat.mtimeMs !== saved.mtime || bytes(fd, saved.boundary - 1, 1)[0] !== 10 || bytes(fd, saved.offset - 1, 1)[0] !== 10) return;
  const header = bytes(fd, saved.offset, Math.min(256, saved.boundary - saved.offset)).toString("utf8");
  if (eventPrefix.exec(header)?.[1] !== "task_complete" || Date.parse(/"timestamp"\s*:\s*"([^"]+)"/.exec(header)?.[1]) !== saved.at) return;
  return saved;
}
function recent(fd, size, boundary, seed, retainedBudget) {
  const floor = Math.max(0, boundary - 1, size - (retainedBudget ?? recoveryLimit));
  let end = size, span = tailLimit, buf;
  for (; ; ) {
    const start = Math.max(floor, size - span);
    const chunk = bytes(fd, start, end - start);
    if (chunk.length !== end - start) throw Error("rollout changed");
    buf = buf ? Buffer.concat([chunk, buf]) : chunk;
    const contiguous = start <= boundary;
    const state = contiguous ? { ...seed, turn: seed.turn && { ...seed.turn } } : {};
    readEvents(buf, start, state);
    if (start === floor || state.usage && state.finished?.tpsBasis === "turn-average") {
      const last = buf.lastIndexOf(10);
      let ordinal;
      if (retainedBudget && buf.at(-1) === 10) {
        const pos = buf.lastIndexOf(10, buf.length - 2) + 1;
        const match = /^\{"timestamp":"[^"]+","ordinal":(\d+),/.exec(buf.toString("utf8", pos, pos + 128));
        if (match && (pos || !start)) ordinal = Number(match[1]);
      }
      if (!contiguous && !state.usage && seed.usage) state.usage = seed.usage;
      if (!contiguous && !state.finished && seed.finished) state.finished = seed.finished;
      if (!contiguous && seed.history) state.history = mergeRows(state.history, seed.history);
      return {
        state,
        start,
        ordinal,
        length: buf.length,
        boundary: last >= 0 ? start + last + 1 : contiguous ? boundary : size,
        limited: !contiguous && (!state.usage || !state.finished || !state.checkpoint)
      };
    }
    end = start;
    span *= 2;
  }
}
function previousPage(state, start, end) {
  if (!start) return 0;
  return state.splitEnd < end ? state.splitEnd : state.oldest ?? start;
}
function earlier(fd, end, budget, state) {
  const start = Math.max(0, end - budget);
  const page = {}, buf = bytes(fd, start, end - start);
  if (buf.length !== end - start) throw Error("rollout changed");
  readEvents(buf, start, page);
  if (!state.history?.length && page.checkpoint) state.recovered = page.checkpoint;
  state.history = mergeRows(state.history, page.history);
  return previousPage(page, start, end);
}
function readCurrent(fd, stat, path, id, directory, home, head, snapshots2, older) {
  if (head.legacyOnly && /"ordinal"\s*:/.test(bytes(fd, 0, 128).toString("utf8").split("\n", 1)[0]))
    return { unavailable: true };
  const key2 = JSON.stringify([path, directory]);
  const prev = cache.get(key2);
  const same = prev && prev.dev === stat.dev && prev.ino === stat.ino && prev.birth === stat.birthtimeMs;
  const warm = same && (!snapshots2 || prev.snapshots === snapshots2);
  const unchanged = warm && prev.size === stat.size && prev.mtime === stat.mtimeMs;
  if (unchanged && !(older && prev.receipt.moreHistory)) return prev.receipt;
  const append = unchanged || warm && stat.size > prev.size;
  if (!append && !ownsSession(fd, id, directory)) return;
  const diskKey = snapshots2 && snapshotKey(path, directory, stat);
  const stored = !append && snapshots2 && snapshots2.get(diskKey);
  const saved = stored && verifiedSnapshot(fd, stat, stored[0]);
  let seed = {}, cursor;
  if (append) seed = prev.state;
  else if (saved) {
    seed = { usage: saved.usage, finished: saved.finished, total: saved.total, context: saved.context, history: stored[1] };
    cursor = stored[2];
    if (!seed.history) {
      seed.history = [[saved.at, saved.usage.lastRequestHit, saved.usage.sessionHit, saved.finished.tps]];
      cursor = earlier(fd, saved.boundary, tailLimit, seed);
    }
  } else if (head.revertedAt) seed = retainedState(historyBase(fd, stat.size), home, id, directory);
  const from = append ? prev.boundary : saved?.boundary || 0;
  const { state, start, boundary, limited } = recent(fd, stat.size, from, seed);
  if (append) cursor = prev.cursor;
  if (cursor == null || start > from) cursor = previousPage(state, start, stat.size);
  delete state.oldest;
  delete state.splitEnd;
  const canRead = () => cursor > 0 && (state.history?.length || 0) < historyLimit;
  const recover = !append && !saved && !state.history?.length && (state.turn || state.usage);
  if ((older || recover) && canRead()) cursor = earlier(fd, cursor, recoveryLimit, state);
  const checkpoint = state.checkpoint;
  delete state.checkpoint;
  const anchor = checkpoint || state.recovered || (append ? prev.anchor : saved);
  if (snapshots2 && anchor && (checkpoint || state.recovered || older || saved && !stored[1]))
    snapshots2.save(diskKey, anchor, stat, state.history?.filter((row) => row[0] <= anchor.at), cursor);
  delete state.recovered;
  const measurement2 = state.live || state.finished;
  const sample = state.usage || measurement2 || state.context ? {
    ...state.usage,
    ...measurement2,
    ...state.context && { context: state.context }
  } : void 0;
  const receipt = {
    sample,
    history: state.history,
    moreHistory: canRead(),
    limited: limited || !!(!checkpoint && (state.limited || append && prev.receipt.limited)),
    restored: !!((saved || append && prev.receipt.restored) && !checkpoint && state.usage === seed.usage && !state.live)
  };
  delete state.limited;
  cache.delete(key2);
  cache.set(key2, {
    dev: stat.dev,
    ino: stat.ino,
    birth: stat.birthtimeMs,
    size: stat.size,
    mtime: stat.mtimeMs,
    boundary,
    state,
    receipt,
    snapshots: snapshots2,
    anchor,
    cursor
  });
  if (cache.size > 16) cache.delete(cache.keys().next().value);
  return receipt;
}
function readReceipt(head, id, directory, home, snapshots2, older) {
  if (!directory) return {};
  for (const path of head.files) {
    const result = withRollout(path, home, (fd, stat) => readCurrent(fd, stat, path, id.toLowerCase(), directory, home, head, snapshots2, older));
    if (result) return { ...result, revertedAt: head.revertedAt };
  }
  return { unavailable: head.unavailable, revertedAt: head.revertedAt };
}
function sourceFor(id, explicitHome) {
  const home = explicitHome ?? codexHome();
  const head = currentRollout(home, id);
  const profile = process.env.ORCA_USER_DATA_PATH;
  const primary = { home, head };
  if (explicitHome || !profile || !isAbsolute2(profile) || !(head.missing || head.legacyOnly)) return primary;
  const shared = join3(profile, "codex-runtime-home", "home");
  try {
    if (home === shared || !lstatSync3(shared, { throwIfNoEntry: false })?.isDirectory() || !insideHome(shared, profile)) return primary;
    if (head.legacyOnly && head.files.some((file) => lstatSync3(file, { throwIfNoEntry: false }))) return primary;
    const managed = currentRollout(shared, id);
    if (!managed.legacyOnly && !managed.missing) return { home: shared, head: managed };
  } catch {
  }
  return primary;
}
function codexReceipt(id, directory, explicitHome, snapshots2, older = false) {
  const { home, head } = sourceFor(id, explicitHome);
  return readReceipt(head, id, directory, home, snapshots2, older);
}
function watchLocalCodexUsage(id, directory, onChange, explicitHome, snapshots2) {
  let stop2;
  function bind(source) {
    const { home } = source;
    let initial = true, retries = 0;
    stop2 = watchLocalEntries((schedule) => {
      if (!initial) source = sourceFor(id, explicitHome);
      initial = false;
      if (source.home !== home) return [];
      const head = source.head;
      if (!head.retry) retries = 0;
      else if (retries++ < 3) schedule();
      return [...head.files, ...head.signals || []];
    }, home, () => {
      if (source.home !== home) {
        stop2();
        bind(source);
      }
      onChange(readReceipt(source.head, id, directory, source.home, snapshots2));
    });
  }
  bind(sourceFor(id, explicitHome));
  const dispose = () => stop2();
  dispose.status = () => stop2.status();
  return dispose;
}

// plugins/opencode-metrics/src/exports.mjs
import { watch as watch2 } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { basename as basename2, isAbsolute as isAbsolute5 } from "node:path";

// lib/metrics-core/export-store.mjs
import { createHash as createHash2, randomUUID } from "node:crypto";
import { lstatSync as lstatSync4, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute as isAbsolute3, join as join4, posix, win32 as win322 } from "node:path";
var codexThreadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
var sessionId = (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,180}$/.test(id);
var snapshotName = /^(?:\d{16}|\d{20})-[a-f0-9-]{36}\.json$/;
function snapshotDirectory(store, harness, cwd, id) {
  if (!isAbsolute3(store)) throw Error("Use an absolute path to a private metrics directory.");
  if (harness === "codex") {
    if (typeof id !== "string" || !codexThreadId.test(id)) return;
    return join4(store, createHash2("sha256").update(JSON.stringify(["codex", id.toLowerCase()])).digest("hex"));
  }
  if (harness !== "antigravity" || !sessionId(id) || typeof cwd !== "string" || !posix.isAbsolute(cwd) && !win322.isAbsolute(cwd)) return;
  const canonical2 = directoryKey(cwd);
  const key2 = createHash2("sha256").update(JSON.stringify(["antigravity", canonical2, id])).digest("hex");
  return join4(store, key2);
}
function privateDirectory(path) {
  const st = lstatSync4(path);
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
      const file = join4(dir, name);
      const st = lstatSync4(file);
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
  if (!isAbsolute3(store)) throw Error("Use an absolute path to a private metrics directory.");
  mkdirSync(store, { recursive: true, mode: 448 });
  if (!privateDirectory(store)) throw Error("Use a dedicated private metrics directory.");
}
function writeExport(store, dir, order, value) {
  prepareExportStore(store);
  mkdirSync(dir, { recursive: true, mode: 448 });
  if (!privateDirectory(dir))
    throw Error("The session metrics directory must be private.");
  const name = order + "-" + randomUUID();
  const tmp = join4(dir, name + ".tmp");
  writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 384 });
  try {
    renameSync(tmp, join4(dir, name + ".json"));
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
  for (const old of snapshots(dir).slice(1)) {
    try {
      unlinkSync(join4(dir, old));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return true;
}

// lib/metrics-core/agy-local-usage.mjs
import { createHash as createHash3 } from "node:crypto";
import { closeSync as closeSync3, constants as constants3, fstatSync as fstatSync2, lstatSync as lstatSync5, openSync as openSync3, readSync as readSync3 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { isAbsolute as isAbsolute4, join as join5, relative as relative3 } from "node:path";
var uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
var tailLimit2 = 1024 * 1024;
var lastRead;
function listedNativeAgy(scope, id) {
  if (!scope?.directory || typeof id !== "string" || !uuid.test(id)) return false;
  const rows = scope.candidates.filter((row) => row.harness === "antigravity" && row.sessionId === id);
  return rows.length === 1 && !rows[0].terminalId;
}
function transcripts(id, home, chat, profile) {
  if (typeof id !== "string" || !uuid.test(id) || !isAbsolute4(home)) return {};
  const tail = join5("brain", id, ".system_generated", "logs", "transcript.jsonl");
  const legacy = join5(home, ".gemini", "antigravity-cli", tail);
  if (!profile || !isAbsolute4(profile)) return { legacy };
  const gemini = join5(home, ".gemini");
  const crossVolume = isAbsolute4(relative3(gemini, profile));
  const slots = crossVolume ? join5(gemini, "sessions") : join5(profile, "agy-sessions");
  const slotRoot = crossVolume ? home : profile;
  const slot = typeof chat === "string" && uuid.test(chat) ? join5(slots, createHash3("sha256").update(chat).digest("hex").slice(0, 32), tail) : void 0;
  try {
    if (lstatSync5(slots, { throwIfNoEntry: false })) return { slot, slotRoot };
    return { legacy, slot, slotRoot };
  } catch {
    return {};
  }
}
var valid2 = (n) => Number.isSafeInteger(n) && n >= 0;
function accounting(prefix) {
  const stop2 = /,\s*"(?:content|tool_calls|tool_results|thinking|attachments)"\s*:/.exec(prefix);
  let row;
  try {
    row = JSON.parse(stop2 ? prefix.slice(0, stop2.index) + "}" : prefix);
  } catch {
    return;
  }
  if (!row || typeof row.type !== "string") return;
  if (row.type !== "PLANNER_RESPONSE" || row.source !== "MODEL" || row.status !== "DONE") return null;
  const at = Date.parse(row.created_at);
  if (!Number.isFinite(at) || at <= 0) return;
  const gemini = typeof row.model === "string" && /^gemini-[\w.-]+$/i.test(row.model);
  const cached = gemini && valid2(row.cache_read_tokens) ? row.cache_read_tokens : null;
  const input = cached !== null && valid2(row.input_tokens) && valid2(row.input_tokens + cached) ? row.input_tokens + cached : null;
  return {
    at,
    hit: input > 0 ? cached / input : null,
    step: row.step_index,
    input,
    cached,
    output: gemini && valid2(row.output_tokens) ? row.output_tokens : null
  };
}
function lastReply(bytes2, start) {
  let end = bytes2.lastIndexOf(10);
  while (end > 0) {
    const prev = bytes2.lastIndexOf(10, end - 1);
    if (prev < 0 && start) return;
    const prefix = bytes2.subarray(prev + 1, Math.min(end, prev + 1 + 4096)).toString("utf8");
    end = prev;
    if (!prefix.trim()) continue;
    const row = accounting(prefix);
    if (row !== null) return row && { at: row.at, hit: row.hit };
  }
}
var lastPanel;
async function readAgyPanelUsage(id, signal, chat, home = homedir2(), profile = process.env.ORCA_USER_DATA_PATH) {
  const { legacy, slot, slotRoot } = transcripts(id, home, chat, profile);
  const path = legacy || slot;
  if (!path) return;
  let fd;
  try {
    let consume = function() {
      const prefix = header.toString("utf8", 0, used);
      if (!prefix.trim()) return;
      const row = accounting(prefix);
      if (row === null) return;
      if (!row) {
        partial = true;
        return;
      }
      if (valid2(row.step)) {
        if (row.step <= step) {
          partial = true;
          return;
        }
        step = row.step;
      }
      latest = row;
      for (const k of Object.keys(total)) {
        total[k] = valid2(total[k]) && valid2(row[k]) && valid2(total[k] + row[k]) ? total[k] + row[k] : null;
      }
    };
    signal.throwIfAborted();
    if (!insideHome(path, legacy ? home : slotRoot)) return;
    fd = openSync3(path, constants3.O_RDONLY | (constants3.O_NOFOLLOW || 0) | (constants3.O_NONBLOCK || 0));
    const stat = fstatSync2(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size) return;
    const key2 = (s) => JSON.stringify([path, s.dev, s.ino, s.size, s.ctimeMs, s.mtimeMs, s.nlink]);
    const version = key2(stat);
    if (lastPanel?.version === version) return lastPanel.sample;
    const start = Math.max(0, stat.size - 64 * tailLimit2);
    const buf = Buffer.allocUnsafe(Math.min(stat.size, 256 * 1024));
    const header = Buffer.allocUnsafe(4096);
    let used = 0, skipping = start > 0, partial = skipping, latest, step = -1;
    const total = { input: 0, cached: 0, output: 0 };
    for (let pos = start; pos < stat.size; ) {
      signal.throwIfAborted();
      const n = readSync3(fd, buf, 0, Math.min(buf.length, stat.size - pos), pos);
      if (!n) return;
      const block = buf.subarray(0, n);
      for (let i = 0; i < n; ) {
        const end = block.indexOf(10, i);
        if (!skipping && used < header.length) used += block.copy(header, used, i, end < 0 ? n : end);
        if (end < 0) break;
        if (!skipping) consume();
        used = 0;
        skipping = false;
        i = end + 1;
      }
      pos += n;
      if (pos < stat.size) await new Promise((resolve) => setImmediate(resolve));
    }
    if (!latest || key2(fstatSync2(fd)) !== version) return;
    const { at, hit: hit2, input, cached, output } = latest;
    const sample = {
      at,
      hit: hit2,
      tokens: { current: { input, cached, output }, total, partial, source: "gemini" },
      sessionHit: !partial && total.input > 0 && valid2(total.cached) ? total.cached / total.input : null
    };
    lastPanel = { version, sample };
    return sample;
  } catch {
    signal.throwIfAborted();
  } finally {
    if (fd !== void 0) closeSync3(fd);
  }
}
function readLocalAgyUsage(id, home = homedir2(), chat, profile = process.env.ORCA_USER_DATA_PATH) {
  const { legacy, slot, slotRoot } = transcripts(id, home, chat, profile);
  const path = legacy || slot;
  if (!path) return;
  let fd;
  try {
    if (!insideHome(path, legacy ? home : slotRoot)) return;
    fd = openSync3(path, constants3.O_RDONLY | (constants3.O_NOFOLLOW || 0) | (constants3.O_NONBLOCK || 0));
    const stat = fstatSync2(fd);
    if (!stat.isFile() || stat.nlink !== 1) return;
    if (lastRead?.path === path && lastRead.ino === stat.ino && lastRead.dev === stat.dev && lastRead.size === stat.size && lastRead.ctime === stat.ctimeMs && lastRead.mtime === stat.mtimeMs) return lastRead.sample;
    const size = Math.min(tailLimit2, stat.size), start = stat.size - size;
    const buf = Buffer.allocUnsafe(size);
    const length = readSync3(fd, buf, 0, size, start);
    const sample = lastReply(buf.subarray(0, length), start);
    lastRead = { path, ino: stat.ino, dev: stat.dev, size: stat.size, ctime: stat.ctimeMs, mtime: stat.mtimeMs, sample };
    return sample;
  } catch {
  } finally {
    if (fd !== void 0) closeSync3(fd);
  }
}
function watchLocalAgyUsage(id, onChange, home = homedir2(), chat, profile = process.env.ORCA_USER_DATA_PATH) {
  const { legacy, slot, slotRoot } = transcripts(id, home, chat, profile);
  const stopLegacy = legacy && watchLocalEntries([legacy], home, onChange);
  const stopSlot = slot && watchLocalEntries([slot], slotRoot, onChange);
  return () => {
    stopLegacy?.();
    stopSlot?.();
  };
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
  const speed2 = measured && saved.tpsBasis === speedBasis && Number.isFinite(saved.tps) && saved.tps > 0 ? { tps: saved.tps, tpsBasis: speedBasis, tpsObservedAt: saved.tpsObservedAt } : { tps: null };
  const w = saved.rateWindow;
  if (w && count(w.at) !== null && w.at <= saved.observedAt && count(w.total) !== null && count(w.seen) !== null && w.seen >= w.total)
    speed2.rateWindow = { at: w.at, total: w.total, seen: w.seen };
  return speed2;
}
function readAgySnapshot(store, cwd, id) {
  const saved = readExport(store, snapshotDirectory(store, "antigravity", cwd, id));
  if (saved?.schema !== 1 || !Number.isSafeInteger(saved.observedAt)) return null;
  const counts2 = saved.counts;
  if (!counts2 || !["input", "output", "cacheRead", "cacheWrite"].every((k) => counts2[k] === null || count(counts2[k]) !== null)) return null;
  return {
    schema: 1,
    model: safeModel(saved.model),
    counts: { input: counts2.input, output: counts2.output, cacheRead: counts2.cacheRead, cacheWrite: counts2.cacheWrite },
    total: totals(saved.total?.input, saved.total?.output),
    contextUsedPercent: percentage(saved.contextUsedPercent),
    lastRequestHit: certainHit(counts2),
    sessionHit: null,
    ...restoredSpeed(saved),
    observedAt: saved.observedAt
  };
}

// lib/metrics-core/codex-receiver.mjs
import { createServer } from "node:http";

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
function count2(value) {
  if (typeof value === "string" && /^\d{1,16}$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function telemetryRecord(log, allowed) {
  const fields2 = /* @__PURE__ */ new Map();
  for (const item of list(log?.attributes)) {
    if (!keys.has(item?.key)) continue;
    if (fields2.has(item.key)) return;
    fields2.set(item.key, item.key === "error.message" ? true : item.value?.stringValue ?? item.value?.intValue);
  }
  const identity = fields2.get("conversation.id");
  const threadId = typeof identity === "string" && identity.length === 36 ? identity.toLowerCase() : null;
  if (!["codex.sse_event", "codex.websocket_request", "codex.turn_ttft"].includes(fields2.get("event.name"))) return;
  if (!threadId || !codexThreadId.test(threadId)) return;
  if (allowed && !allowed.has(threadId)) return;
  const timestamp = [log.timeUnixNano, log.observedTimeUnixNano].find((value) => typeof value === "string" && /^[1-9]\d{0,19}$/.test(value));
  if (timestamp) return { threadId, fields: fields2, timestamp };
}
function completion({ fields: fields2, threadId, timestamp }) {
  if (fields2.get("event.name") !== "codex.sse_event" || fields2.get("event.kind") !== "response.completed") return;
  const totalInput = count2(fields2.get("input_token_count"));
  const cacheRead = count2(fields2.get("cached_token_count"));
  if (totalInput === null || cacheRead === null || cacheRead > totalInput) return;
  const totalOutput = count2(fields2.get("output_token_count"));
  const reasoning = count2(fields2.get("reasoning_token_count"));
  if (totalOutput !== null && reasoning !== null && reasoning > totalOutput) return;
  return {
    threadId,
    observedAtUnixNano: timestamp,
    totalInput,
    cacheRead,
    cacheWrite: count2(fields2.get("cache_write_token_count")),
    totalOutput,
    reasoning,
    lastRequestHit: totalInput ? cacheRead / totalInput : null,
    tps: null,
    ...count2(fields2.get("ttft_ms")) !== null && { ttft: count2(fields2.get("ttft_ms")) }
  };
}
function observeResponse(clock, { fields: fields2, timestamp }, sample) {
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
  const name = fields2.get("event.name");
  if (name === "codex.websocket_request") {
    clock.start = clock.end = clock.firstOutput = null;
    clock.open = 0;
    clock.socketSent = !fields2.has("error.message") && fields2.get("success") === "true" ? at : null;
    return;
  }
  if (name === "codex.turn_ttft") {
    if (clock.socketSent != null) clock.firstOutput = at;
    return;
  }
  const kind = fields2.get("event.kind");
  if (fields2.has("error.message") || kind === "response.failed" || kind === "response.incomplete") {
    clock.start = clock.end = clock.socketSent = clock.firstOutput = null;
    if (kind === "response.failed" || kind === "response.incomplete") clock.open = Math.max(0, clock.open - 1);
    return;
  }
  if (kind === "response.completed" && clock.socketSent != null) {
    const sent = clock.socketSent, first = clock.firstOutput;
    clock.socketSent = clock.firstOutput = null;
    const ttft = count2(fields2.get("ttft_ms"));
    if (sample && first != null && ttft !== null && Math.abs(Number(first - sent) / 1e6 - ttft) <= 250)
      return { seconds: Number(at - first) / 1e9, basis: "first-output-window" };
    return;
  }
  if (kind === "response.created") {
    clock.socketSent = clock.firstOutput = null;
    clock.start = clock.open === 0 ? at : null;
    clock.end = null;
    clock.open++;
  } else if (kind === "response.completed" && count2(fields2.get("duration_ms")) !== null && !fields2.has("input_token_count")) {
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
  const speed2 = Number.isFinite(saved.tps) && saved.tps > 0 && Number.isSafeInteger(saved.tpsObservedAt) && saved.tpsObservedAt >= 0 && saved.tpsObservedAt <= observedAt;
  return {
    order: saved.order,
    observedAt,
    lastRequestHit: saved.totalInput ? saved.cacheRead / saved.totalInput : null,
    current: { input: saved.totalInput, cached: saved.cacheRead, output: count2(saved.totalOutput) },
    ...count2(saved.ttft) !== null && { ttft: count2(saved.ttft) },
    tpsBasis: speed2 && saved.tpsBasis === "first-output-window" ? "first-output-window" : "response-window",
    tps: speed2 ? saved.tps : null,
    tpsObservedAt: speed2 ? saved.tpsObservedAt : null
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
    totalOutput: count2(sample.totalOutput),
    ...count2(sample.ttft) !== null && { ttft: count2(sample.ttft) },
    tps: sample.tps ?? previous?.tps ?? null,
    tpsBasis: sample.tpsBasis ?? previous?.tpsBasis,
    tpsObservedAt: sample.tps != null ? sample.tpsObservedAt ?? at : previous?.tpsObservedAt ?? null
  });
}

// lib/metrics-core/codex-receiver.mjs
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

// plugins/opencode-metrics/src/exports.mjs
var exportedHarness = (harness) => harness === "codex" || harness === "antigravity";
var metricsHarness = (harness) => harness === "opencode" || harness === "opencode2" || exportedHarness(harness);
var harnessName = (harness) => ({ codex: "Codex", antigravity: "AGY", opencode: "OpenCode", opencode2: "OpenCode 2" })[harness];
function exportedReading(scope, id, snapshots2, older = false) {
  const store = scope.metricsDirectory;
  const label = harnessName(scope.harness);
  const codex = scope.harness === "codex";
  const empty = { external: label, at: 0, summary: { hit: null, speed: null }, canFilter: false };
  if (codex) empty.readAt = Date.now();
  const { sample: local, revertedAt, unavailable, limited, restored, history, moreHistory } = codex ? codexReceipt(id, scope.directory, void 0, snapshots2, older) : {};
  if (codex) {
    empty.sourceLabel = "Codex \u672C\u5730\u8BB0\u5F55";
    if (history?.length) empty.history = history;
    if (moreHistory) empty.moreHistory = true;
    if (limited) empty.limited = true;
    if (restored) empty.restored = true;
  }
  if (unavailable) return { ...empty, note: "\u6682\u65F6\u65E0\u6CD5\u6838\u5B9E\u8FD9\u6761 Codex \u5BF9\u8BDD\u7684\u5F53\u524D\u8BB0\u5F55\u3002" };
  if (revertedAt && !local && !store) return { ...empty, note: "\u56DE\u9000\u540E\u6682\u65E0\u53EF\u7528\u8BFB\u6570\uFF0C\u7B49\u5F85\u4E0B\u4E00\u6B21\u8BF7\u6C42\u3002" };
  if (!local && (!store || !isAbsolute5(store))) return { ...empty, note: limited ? "\u5DF2\u67E5\u5230\u672C\u6B21\u8BFB\u53D6\u4E0A\u9650\uFF0C\u5C1A\u65E0\u53EF\u6838\u5B9E\u7684\u7528\u91CF\u3002" : codex ? "\u5C1A\u672A\u627E\u5230\u672C\u5BF9\u8BDD\u7684 Codex \u7528\u91CF\u8BB0\u5F55\uFF0C\u53EF\u5728\u8BF7\u6C42\u5B8C\u6210\u540E\u5237\u65B0\u3002" : "\u8BF7\u5728\u63D2\u4EF6\u8BBE\u7F6E\u4E2D\u6307\u5B9A\u91C7\u96C6\u5668\u7684\u79C1\u6709\u6307\u6807\u76EE\u5F55\u3002" };
  let row;
  try {
    if (store && isAbsolute5(store)) row = codex ? readCodexSnapshot(store, id) : readAgySnapshot(store, scope.directory, id);
  } catch {
    if (!local) return { ...empty, note: "\u6682\u65F6\u65E0\u6CD5\u8BFB\u53D6\u6307\u6807\u76EE\u5F55\u3002" };
  }
  if (revertedAt && row) {
    if (row.observedAt <= revertedAt) row = void 0;
    else if (row.tpsObservedAt <= revertedAt) row = { ...row, tps: null, tpsObservedAt: null };
  }
  const remote = row;
  if (local?.observedAt && (!row || local.observedAt >= row.observedAt)) {
    row = { ...row, observedAt: local.observedAt, lastRequestHit: local.lastRequestHit, current: local.current };
  }
  if (local?.tps && (!row?.tps || local.tpsStartedAt > row.tpsObservedAt)) {
    row = { ...row, tps: local.tps, tpsObservedAt: local.tpsObservedAt, tpsBasis: local.tpsBasis };
  }
  if (!row) return { ...empty, note: codex ? "\u5C1A\u672A\u53D6\u5F97\u672C\u5BF9\u8BDD\u7684\u7528\u91CF\u8BB0\u5F55\uFF0C\u53EF\u5728\u8BF7\u6C42\u5B8C\u6210\u540E\u5237\u65B0\u3002" : "\u7B49\u5F85\u8FD9\u6761 AGY \u5BF9\u8BDD\u7684\u7EC8\u7AEF\u72B6\u6001\u884C\u91C7\u6837\u3002" };
  const tokens = codex ? {
    current: row.current,
    total: local?.total,
    lagging: !!local?.total && local.observedAt < row.observedAt
  } : {
    current: { input: row.counts.input, cached: row.counts.cacheRead, output: row.counts.output },
    total: row.total,
    source: "statusLine"
  };
  const timing = {};
  if (codex) {
    if (remote && (!local || remote.observedAt > local.observedAt || remote.tps && remote.tpsObservedAt === row.tpsObservedAt))
      empty.sourceLabel = local ? "Codex \u672C\u5730\u8BB0\u5F55\u4E0E\u9065\u6D4B" : "Codex \u9065\u6D4B";
    if (local?.context && local.context.at >= (row.observedAt || 0)) empty.context = local.context;
    if (local?.tpsBasis === "turn-average") {
      timing.turn = local.tps;
      timing.turnAt = local.tpsObservedAt;
      timing.ttft = local.ttft;
    }
    if (row.tpsBasis === "first-output-window") timing.generation = row.tps;
    if (remote?.ttft != null && remote.observedAt >= (local?.tpsObservedAt || 0)) timing.ttft = remote.ttft;
  }
  return {
    ...empty,
    tokens,
    timing,
    sessionHit: local?.sessionHit,
    at: Math.max(row.observedAt || 0, row.tpsObservedAt || 0),
    speedAt: row.tpsObservedAt,
    speedLabel: !codex ? "\u4E0A\u6B21\u5DE5\u4F5C\u533A\u95F4 TPS" : {
      "turn-average": "\u4E0A\u4E2A\u56DE\u5408\u5E73\u5747 TPS\uFF08\u542B\u7B49\u5F85\uFF09",
      "turn-progress": "\u672C\u56DE\u5408\u5E73\u5747 TPS\uFF08\u622A\u81F3\u6700\u8FD1\u8BF7\u6C42\uFF0C\u542B\u7B49\u5F85\uFF09",
      "request-interval": "\u6700\u8FD1\u4E24\u7B14\u7528\u91CF\u4E4B\u95F4\u7684 TPS\uFF08\u542B\u7B49\u5F85\uFF09",
      "first-output-window": "\u4E0A\u6B21\u9996\u7B14\u8F93\u51FA\u81F3\u7ED3\u675F TPS"
    }[row.tpsBasis] || "\u4E0A\u6B21\u54CD\u5E94\u5E73\u5747 TPS\uFF08\u542B\u7B49\u5F85\uFF09",
    summary: { hit: row.lastRequestHit, speed: row.tps == null ? null : { tps: row.tps, approximate: true } }
  };
}
function watchExport(scope, id, onChange, snapshots2) {
  const stopReceipt = watchReceipt(scope, id, onChange);
  let receipt = scope.harness === "codex" && codexReceipt(id, scope.directory, void 0, snapshots2);
  const stopLocal = scope.harness === "codex" && watchLocalCodexUsage(id, scope.directory, (next) => {
    if (!isDeepStrictEqual(next, receipt)) {
      receipt = next;
      onChange();
    }
  }, void 0, snapshots2);
  const stopAgy = scope.nativeAgy && watchLocalAgyUsage(id, onChange, void 0, scope.agyChat);
  const stop2 = () => {
    stopReceipt();
    if (stopLocal) stopLocal();
    if (stopAgy) stopAgy();
  };
  stop2.status = () => stopLocal ? stopLocal.status() : stopAgy ? "events" : "export";
  return stop2;
}
function watchReceipt(scope, id, onChange) {
  const store = scope.metricsDirectory;
  if (!store || !isAbsolute5(store)) return () => {
  };
  const dir = snapshotDirectory(store, scope.harness, scope.directory, id);
  if (!dir) return () => {
  };
  let parent, child, timer, retry, closed = false;
  function schedule() {
    if (!timer && !closed) timer = setTimeout(() => {
      timer = void 0;
      attach();
      onChange();
    }, 60);
  }
  function attach() {
    if (child || closed) return;
    try {
      if (!privateDirectory(store) || !privateDirectory(dir)) return;
      child = watch2(dir, { persistent: false }, schedule);
      child.on("error", () => {
        child?.close();
        child = void 0;
        schedule();
      });
    } catch {
    }
  }
  function watchRoot() {
    if (closed) return;
    try {
      if (!privateDirectory(store)) return;
      parent = watch2(store, { persistent: false }, (_, name) => {
        if (!name || name === basename2(dir)) {
          child?.close();
          child = void 0;
          schedule();
        }
      });
      parent.on("error", () => {
        parent?.close();
        parent = void 0;
        clearTimeout(retry);
        retry = setTimeout(watchRoot, 5e3);
      });
      attach();
    } catch (error) {
      if (error.code === "ENOENT") retry = setTimeout(() => {
        watchRoot();
        if (parent) schedule();
      }, 5e3);
    }
  }
  watchRoot();
  return () => {
    closed = true;
    clearTimeout(timer);
    clearTimeout(retry);
    child?.close();
    parent?.close();
  };
}
function manageCodexReceiver(orca) {
  let revision = 0, receiver, current, queue = Promise.resolve(), stopped = false, issue;
  function configure() {
    const at = ++revision;
    queue = queue.then(async () => {
      const settings = stopped ? {} : await orca.settings.get();
      if (at !== revision) return;
      const port = settings.codexPort, store = settings.metricsDirectory;
      const key2 = port ? JSON.stringify([port, store]) : null;
      if (current === key2 && !issue) return;
      if (receiver) await receiver.close();
      receiver = void 0;
      current = key2;
      issue = void 0;
      if (!port || stopped) return;
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || !store || !isAbsolute5(store)) {
        issue = "\u8BF7\u6838\u5BF9 Codex \u9065\u6D4B\u7AEF\u53E3\u548C\u79C1\u6709\u6307\u6807\u76EE\u5F55\u3002";
        return;
      }
      prepareExportStore(store);
      const next = createCodexMetricsReceiver(null, (sample) => captureCodexSnapshot(store, sample), { allExported: true });
      await next.listen(port);
      receiver = next;
    }).catch(() => {
      current = void 0;
      issue = "Codex \u63A5\u6536\u5668\u672A\u542F\u52A8\uFF0C\u8BF7\u6838\u5BF9\u672C\u673A\u7AEF\u53E3\u548C\u6307\u6807\u76EE\u5F55\u6743\u9650\u3002";
    });
    return queue;
  }
  void configure();
  return { configure, warning: () => issue, dispose() {
    stopped = true;
    return configure();
  } };
}

// plugins/opencode-metrics/src/native-agy.mjs
import { createHash as createHash4 } from "node:crypto";

// lib/open-plugin-panel.mjs
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute as isAbsolute6, posix as posix2, win32 as win323 } from "node:path";
import { lstatSync as lstatSync6 } from "node:fs";
function desktopCliCandidates({ platform, resourcesPath, execPath }) {
  const win = platform === "win32";
  const path = win ? win323 : posix2;
  const cli = win ? "orca.exe" : "orca";
  const roots = /* @__PURE__ */ new Set();
  if (resourcesPath && path.isAbsolute(resourcesPath)) roots.add(resourcesPath);
  if (execPath && path.isAbsolute(execPath)) {
    const exe = path.normalize(execPath);
    const dir = path.dirname(exe);
    const runtime = path.join("runtime", "bun-aot", win ? "orca-runtime.exe" : "orca-runtime");
    if (exe.endsWith(path.sep + runtime)) {
      const root = path.dirname(path.dirname(dir));
      if (path.basename(root).toLowerCase() === "resources") roots.add(root);
    } else if (platform === "darwin") {
      if (exe.endsWith("/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper"))
        roots.add(path.join(dir, "../../../..", "Resources"));
      else if (exe.endsWith("/Contents/MacOS/Orca")) roots.add(path.join(dir, "../Resources"));
    } else if (/^orca(?:\.exe)?$/i.test(path.basename(exe))) {
      roots.add(path.join(dir, "resources"));
    }
  }
  return [...roots].map((root) => path.join(root, "bin", cli));
}
async function runDesktopCli(args, signal) {
  if (!isAbsolute6(process.env.ORCA_USER_DATA_PATH || "")) return void 0;
  const command = desktopCliCandidates(process).find((path) => {
    try {
      return lstatSync6(path).isFile();
    } catch {
      return false;
    }
  });
  if (!command) return void 0;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  delete env.ORCA_CLI_COMMAND;
  const { stdout } = await promisify(execFile)(
    command,
    [...args, "--environment", "local"],
    { shell: false, windowsHide: true, timeout: 15e3, maxBuffer: 1024 * 1024, env, signal }
  );
  return stdout;
}
async function openPluginPanel(plugin, panel) {
  return await runDesktopCli(["plugin", "open", plugin, "--panel", panel]) !== void 0;
}

// session-metrics/src/sampling.js
function streamingSpeed(length, created, first, now) {
  const elapsed = now - (first > created ? first : created);
  if (!length || !Number.isFinite(elapsed) || elapsed < 500) return;
  return Math.max(1, Math.round(length / 4)) / (elapsed / 1e3);
}
function generatedLength(parts, toolLengths) {
  let length = 0;
  for (const part of parts) {
    if (part.type === "text" || part.type === "reasoning") length += part.text.length;
    if (part.type !== "tool") continue;
    if (part.state.status === "streaming") toolLengths.set(part.id, part.state.input.length);
    length += toolLengths.get(part.id) ?? 0;
  }
  return length;
}

// plugins/opencode-metrics/src/native-agy.mjs
var uuid2 = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
var storageKey = (scope, id) => "metrics.agy.turn." + createHash4("sha256").update(sessionKey({ ...scope, harness: "antigravity", runtime: "" }, id)).digest("hex");
async function query(args, signal) {
  const output = await runDesktopCli(["agent", ...args, "--json"], signal);
  if (!output) return;
  const response = JSON.parse(output);
  if (response.ok) return response.result;
}
function createNativeAgy({ storage, host }, publish, cli = query) {
  const turns = /* @__PURE__ */ new Map(), restored = /* @__PURE__ */ new Map(), panes = /* @__PURE__ */ new Map();
  const aliasKey = (workspace, pane) => "metrics.agy.pane." + createHash4("sha256").update(JSON.stringify([workspace, pane])).digest("hex");
  const stop2 = new AbortController();
  let scope;
  const candidate = (id) => listedNativeAgy(scope, id);
  function currentTurn(source, id) {
    let latest;
    for (const t of turns.values()) {
      if (t.id === id && t.workspaces.includes(source.workspaceId) && (!latest || t.start > latest.start)) latest = t;
    }
    return latest;
  }
  async function measure(source, t) {
    const signal = stop2.signal;
    const listed = await cli(["list", "--worktree", "id:" + t.rawWorkspace, "--state", "done"], signal);
    const rows = listed?.agents?.filter((row) => row.worktreeId === t.rawWorkspace && (!row.hostId || row.hostId === "local") && row.kind === "chat" && row.agent === "antigravity" && row.paneKey === t.pane && uuid2.test(row.orcaSessionId));
    if (rows?.length !== 1 || !valid3()) return;
    const id = rows[0].orcaSessionId;
    const page = await cli(["read", "orca_session_id:" + id, "--limit", "1"], signal);
    const entry = page?.entries?.[0];
    if (!valid3() || page?.orcaSessionId !== id || page.kind !== "chat" || page.agent !== "antigravity" || page.source !== "chat" || page.state !== "done" || page.entries?.length !== 1 || entry?.kind !== "message" || entry.role !== "assistant" || entry.shortened || typeof entry.text !== "string") return;
    const roster = await host.call("agents.list", { workspaceId: source.workspaceId }, { signal });
    const matches = roster.agents.filter((a) => a.agent === "antigravity" && a.sessionId === t.id);
    if (matches.length !== 1 || matches[0].terminalId || matches[0].state !== "done" || matches[0].stateStartedAt !== t.end || !valid3()) return;
    const tps = streamingSpeed(entry.text.length, t.start, void 0, t.end);
    if (!Number.isFinite(tps)) return;
    const value = { at: t.end, tps };
    if (t.value?.at !== value.at || t.value.tps !== tps) {
      await storage.set(storageKey(source, t.id), JSON.stringify(value));
      if (valid3()) await storage.set(aliasKey(t.rawWorkspace, t.pane), JSON.stringify({ id: t.id, at: t.end }));
    }
    if (valid3()) return value;
    function valid3() {
      return !signal.aborted && turns.get(t.pane) === t && currentTurn(source, t.id) === t && scope?.workspaceId === source.workspaceId && candidate(t.id);
    }
  }
  function settle(source, turn, force = false) {
    if (!turn?.end || stop2.signal.aborted) return;
    if (turn.job) return turn.job;
    if (!force && turn.tried) return;
    turn.tried = true;
    turn.job = measure(source, turn).then((value) => {
      if (value && (turn.value?.at !== value.at || turn.value?.tps !== value.tps)) {
        turn.value = value;
        publish(source, turn.id);
      }
    }).catch(() => {
    }).finally(() => {
      turn.job = void 0;
    });
    return turn.job;
  }
  function observe(next) {
    scope = next;
    if (!scope?.directory) return;
    for (const row of scope.candidates) {
      if (row.harness === "antigravity" && candidate(row.sessionId))
        void settle(scope, currentTurn(scope, row.sessionId));
    }
  }
  function status(e) {
    const time = e?.mainAgent?.stateStartedAt;
    if (!e?.paneKey || e.terminalId || !e.workspaceId || !Number.isFinite(time) || time <= 0) return;
    const chat = /^structured-agent-session-([\da-f-]{36}):([\da-f-]{36})$/i.exec(e.paneKey);
    const known = panes.get(e.paneKey);
    if (known && time < known.at) return;
    if (chat && uuid2.test(chat[1]) && uuid2.test(chat[2])) {
      panes.delete(e.paneKey);
      panes.set(e.paneKey, { chat: chat[1], id: e.sessionId, at: time, workspaces: statusWorkspaceIds(e) });
      if (panes.size > 128) panes.delete(panes.keys().next().value);
    }
    const old = restored.get(e.paneKey);
    if (!e.sessionId && e.mainAgent.state === "done" && e.mainAgent.outcome === "success") {
      if (!old || old.at !== time || old.workspace !== e.workspaceId) {
        restored.set(e.paneKey, { pane: e.paneKey, workspace: e.workspaceId, ids: statusWorkspaceIds(e), at: time });
        if (restored.size > 128) restored.delete(restored.keys().next().value);
      }
    } else restored.delete(e.paneKey);
    const prev = turns.get(e.paneKey);
    if (prev && time < (prev.end || prev.start)) return;
    const state = e.mainAgent.state;
    if (state === "working" && uuid2.test(e.sessionId)) {
      if (prev?.id === e.sessionId && prev.start === time) return;
      turns.delete(e.paneKey);
      turns.set(e.paneKey, { pane: e.paneKey, rawWorkspace: e.workspaceId, workspaces: statusWorkspaceIds(e), id: e.sessionId, start: time });
      if (turns.size > 128) turns.delete(turns.keys().next().value);
    } else if (state === "done" && e.mainAgent.outcome === "success" && prev?.id && prev.id === e.sessionId && prev.rawWorkspace === e.workspaceId) {
      if (prev.end || time <= prev.start) return;
      prev.end = time;
      if (scope && prev.workspaces.includes(scope.workspaceId) && candidate(prev.id) && currentTurn(scope, prev.id) === prev)
        void settle(scope, prev);
    } else turns.delete(e.paneKey);
  }
  async function restoreRoster(workspace, agents) {
    if (!restored.size) return agents;
    return Promise.all(agents.map(async (row) => {
      if (row.agent !== "antigravity" || row.terminalId || row.sessionId || row.state !== "done") return row;
      const sameTime = agents.filter((a) => a.agent === row.agent && a.stateStartedAt === row.stateStartedAt);
      const matches = [...restored.values()].filter((r2) => r2.ids.includes(workspace) && r2.at === row.stateStartedAt);
      if (sameTime.length !== 1 || matches.length !== 1) return row;
      const r = matches[0];
      r.lookup ??= Promise.resolve().then(() => storage.get(aliasKey(r.workspace, r.pane))).then((raw) => raw ? JSON.parse(raw) : void 0).catch(() => void 0);
      const alias = await r.lookup;
      if (restored.get(r.pane) !== r || alias?.at !== r.at || !uuid2.test(alias?.id) || agents.some((a) => a.agent === row.agent && a.sessionId === alias.id)) return row;
      const pane = panes.get(r.pane);
      if (pane && pane.at === r.at && !pane.id) pane.id = alias.id;
      return { ...row, sessionId: alias.id };
    }));
  }
  function chatFor(workspace, id) {
    const matches = [...panes.values()].filter((pane) => pane.id === id && pane.workspaces.includes(workspace));
    return matches.length === 1 ? matches[0].chat : void 0;
  }
  async function reading(source, id, receipt, force, panelSignal) {
    if (source.harness !== "antigravity") return receipt;
    const t = currentTurn(source, id);
    if (source.workspaceId === scope?.workspaceId && candidate(id)) await settle(source, t, force);
    let row;
    try {
      row = JSON.parse(await storage.get(storageKey(source, id)));
    } catch {
    }
    const nativeChat = source.workspaceId === scope?.workspaceId && source.directory === scope?.directory && candidate(id);
    const chat = nativeChat && chatFor(source.workspaceId, id);
    const detail = nativeChat && panelSignal && await readAgyPanelUsage(id, panelSignal, chat);
    panelSignal?.throwIfAborted();
    const usage = detail || nativeChat && readLocalAgyUsage(id, void 0, chat);
    const ownSpeed = Number.isFinite(row?.tps) && row.tps > 0 && Number.isFinite(row.at) && row.at > 0 && (!receipt.summary.speed || row.at > receipt.speedAt);
    const at = Math.max(usage?.at || 0, ownSpeed ? row.at : 0, receipt.at);
    return {
      ...receipt,
      at,
      readAt: Date.now(),
      tokens: usage ? detail?.tokens : receipt.tokens,
      sessionHit: usage ? detail?.sessionHit : receipt.sessionHit,
      note: at ? void 0 : "\u7B49\u5F85\u539F\u751F AGY \u5B8C\u6210\u4E00\u8F6E\u6587\u5B57\u56DE\u590D\uFF0C\u6216\u63A5\u6536\u7EC8\u7AEF\u72B6\u6001\u884C\u91C7\u6837\u3002",
      hitLabel: usage ? "\u6700\u8FD1\u56DE\u590D\u547D\u4E2D\u7387" : void 0,
      hitNote: usage?.hit === 0 ? "AGY \u8BB0\u5F55\u4E3A 0\uFF0C\u53EF\u80FD\u662F\u96F6\u547D\u4E2D\uFF0C\u4E5F\u53EF\u80FD\u662F\u6A21\u578B\u672A\u4E0A\u62A5\u3002" : void 0,
      speedAt: ownSpeed ? row.at : receipt.speedAt,
      speedLabel: ownSpeed || !receipt.speedLabel ? "\u4E0A\u6B21\u56DE\u590D\u6298\u7B97 TPS\uFF08\u542B\u7B49\u5F85\uFF09" : receipt.speedLabel,
      summary: {
        hit: usage ? usage.hit : receipt.summary.hit,
        speed: ownSpeed ? { tps: row.tps, approximate: true } : receipt.summary.speed
      }
    };
  }
  return { observe, status, reading, restoreRoster, chatFor, dispose() {
    stop2.abort();
    scope = void 0;
    turns.clear();
    restored.clear();
    panes.clear();
  } };
}

// lib/opencode.mjs
import { execFile as execFile2 } from "node:child_process";
import { access } from "node:fs/promises";
import { isAbsolute as isAbsolute7, win32 as win324 } from "node:path";
var BridgeError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
};
function sameDirectory(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const windows = win324.isAbsolute(a) && /^[a-z]:[\\/]/i.test(a);
  const normalize = (value) => windows ? win324.normalize(value).replace(/[\\/]+$/, "").toLowerCase() : value.replace(/\/+$/, "") || "/";
  return normalize(a) === normalize(b);
}
var openCode = (agent) => agent === "opencode" || agent === "opencode2";
function scopeFrom(context, workspaces, agents, supports = openCode) {
  const workspace = workspaces.find((row) => row.id === context?.workspaceId);
  if (!workspace || !isAbsolute7(workspace.path) && !win324.isAbsolute(workspace.path))
    return { eligible: false, reason: "\u8BF7\u5148\u9009\u62E9\u672C\u673A\u5DE5\u4F5C\u533A\u3002", candidates: [] };
  if (workspace.hostId && workspace.hostId !== "local")
    return { eligible: false, reason: "\u6B64\u7248\u672C\u4EC5\u8BFB\u53D6\u672C\u673A\u5DE5\u4F5C\u533A\u3002", candidates: [] };
  const candidates = agents.filter((row) => supports(row.agent)).map((row) => ({
    id: row.sessionId || row.terminalId,
    harness: row.agent,
    sessionId: row.sessionId || null,
    terminalId: row.terminalId || null,
    title: row.title || row.task?.title || (openCode(row.agent) ? "OpenCode" : row.agent),
    ...supports !== openCode && Number.isFinite(row.stateStartedAt) && { stateStartedAt: row.stateStartedAt },
    state: row.state
  })).filter((row) => row.id);
  return {
    eligible: candidates.length > 0,
    reason: candidates.length ? "" : supports === openCode ? "\u5F53\u524D\u5DE5\u4F5C\u533A\u672A\u53D1\u73B0 OpenCode \u5E95\u5C42\uFF0C\u5DF2\u505C\u6B62\u8BFB\u53D6\u3002" : "\u5F53\u524D\u5DE5\u4F5C\u533A\u6CA1\u6709\u652F\u6301\u7684\u4F1A\u8BDD\u3002",
    workspaceId: workspace.id,
    directory: workspace.path,
    name: context.displayName,
    ...supports !== openCode && { otherWorking: agents.some((row) => row.state === "working" && (!supports(row.agent) || !row.sessionId && !row.terminalId)) },
    mixed: agents.some((row) => row.agent && (!supports(row.agent) || supports !== openCode && !row.sessionId && !row.terminalId)),
    candidates
  };
}
async function readScope(host, signal, supports, makeScope = scopeFrom) {
  const call = (name, input) => host.call(name, input, { signal });
  const context = await call("workspace.readContext");
  if (!context?.workspaceId) return scopeFrom(null, [], []);
  const [workspaces, agents] = await Promise.all([
    call("workspace.list"),
    call("agents.list", { workspaceId: context.workspaceId })
  ]);
  const current = await call("workspace.readContext");
  if (current?.workspaceId !== context.workspaceId)
    throw new BridgeError("changed", "\u5DE5\u4F5C\u533A\u5DF2\u5207\u6362\uFF0C\u6B63\u5728\u91CD\u65B0\u8BFB\u53D6\u3002");
  return makeScope(context, workspaces.workspaces, agents.agents, supports);
}
function selectAgent(scope, selected, prompt = "\u8BF7\u9009\u62E9\u8981\u8BFB\u53D6\u7684 OpenCode \u4F1A\u8BDD\u3002") {
  if (!scope.eligible) throw new BridgeError("inactive", scope.reason);
  const match = scope.candidates.find((row) => row.id === selected);
  if (match) return match;
  if (!selected && !scope.mixed && scope.candidates.length === 1) return scope.candidates[0];
  throw new BridgeError("selection", prompt);
}
async function executable(setting = "", platform = process.platform) {
  if (setting) {
    if (!isAbsolute7(setting) && !win324.isAbsolute(setting))
      throw new BridgeError("executable", "\u8BF7\u586B\u5199 OpenCode \u53EF\u6267\u884C\u6587\u4EF6\u7684\u5B8C\u6574\u8DEF\u5F84\u3002");
    if (/\.(cmd|bat)$/i.test(setting))
      throw new BridgeError("executable", "\u8BF7\u9009\u62E9 opencode.exe\uFF0C\u907F\u514D\u4F7F\u7528\u6279\u5904\u7406\u542F\u52A8\u5668\u3002");
    return setting;
  }
  if (platform === "darwin") {
    const bundled = "/Applications/OpenCode.app/Contents/Resources/opencode-cli";
    try {
      await access(bundled);
      return bundled;
    } catch {
    }
  }
  return platform === "win32" ? "opencode.exe" : "opencode";
}
function apiArguments(method, route, params = {}, input) {
  const allowed = method === "get" && input === void 0 && (route === "/api/session" || /^\/api\/session\/[\w-]{1,180}(?:\/message)?$/.test(route));
  if (!allowed) throw new BridgeError("route", "\u6B64\u63A5\u53E3\u4E0D\u5728\u63D2\u4EF6\u7684\u8BFB\u53D6\u8303\u56F4\u5185\u3002");
  const query2 = new URLSearchParams();
  for (const [key2, value] of Object.entries(params)) if (value != null) query2.set(key2, String(value));
  const args = ["api", method, route + (query2.size ? "?" + query2 : "")];
  return args;
}
function createClient(command, directory, run = execFile2) {
  return (method, route, params = {}, input, signal) => new Promise((resolve, reject) => {
    const args = apiArguments(method, route, params, input);
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ORCA_CLI_COMMAND;
    run(command, args, {
      cwd: directory,
      env,
      signal,
      timeout: 2e4,
      maxBuffer: 24 * 1024 * 1024,
      windowsHide: true,
      encoding: "utf8",
      shell: false
    }, (error, stdout) => {
      if (signal?.aborted) return reject(signal.reason);
      if (error) return reject(new BridgeError("connection", "\u65E0\u6CD5\u8BFB\u53D6 OpenCode 2.4 API\u3002\u8BF7\u786E\u8BA4\u670D\u52A1\u5DF2\u8FD0\u884C\u53CA CLI \u8DEF\u5F84\u6B63\u786E\u3002"));
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new BridgeError("protocol", "OpenCode \u8FD4\u56DE\u4E86\u65E0\u6CD5\u8BC6\u522B\u7684\u6570\u636E\u3002"));
      }
    });
  });
}
async function verifySession(client, id, directory, signal) {
  if (!id || typeof id !== "string" || !/^[\w-]{1,180}$/.test(id))
    throw new BridgeError("session", "\u6B64 OpenCode \u4F1A\u8BDD\u5C1A\u672A\u63D0\u4F9B\u53EF\u8BFB\u53D6\u7684 ID\u3002");
  const { data } = await client("get", `/api/session/${id}`, {}, void 0, signal);
  if (data?.id !== id || !sameDirectory(data.location?.directory, directory))
    throw new BridgeError("session", "OpenCode \u4F1A\u8BDD\u4E0D\u5C5E\u4E8E\u5F53\u524D\u5DE5\u4F5C\u533A\uFF0C\u5DF2\u505C\u6B62\u8BFB\u53D6\u3002");
  return data;
}
function failure(error) {
  return { error: error instanceof BridgeError ? error.message : "\u8BFB\u53D6\u672A\u5B8C\u6210\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002" };
}

// lib/metrics-core/reading.mjs
var origins = { auto: "\u5BBF\u4E3B\u9009\u4E2D", inferred: "\u6839\u636E\u5DE5\u4F5C\u533A\u63A8\u5B9A", recent: "\u6700\u8FD1\u6709\u6D3B\u52A8\u7684\u4F1A\u8BDD", manual: "\u624B\u52A8\u56FA\u5B9A" };
var rateText = (hit2) => Number.isFinite(hit2) ? Number((hit2 * 100).toFixed(1)) + "%" : "\u2014";
var clockText = (at) => Number.isFinite(at) && at > 0 ? new Date(at).toLocaleString() : "\u2014";
function measurementKey(data) {
  const { summary, tokens } = data;
  if (!data.at || !summary || data.note) return;
  return JSON.stringify([
    data.external ? data.at : summary.measuredAt,
    summary.hit,
    summary.lastHit,
    data.sessionHit,
    data.estimate,
    summary.speed?.tps,
    data.speedAt,
    summary.totals,
    summary.counted,
    summary.missing,
    tokens?.current?.input,
    tokens?.current?.cached,
    tokens?.current?.output,
    data.context?.used,
    data.context?.limit,
    !!data.running,
    data.complete
  ]);
}
function measurementDetails(data) {
  const { summary, external, tokens } = data;
  const partial = !!(data.limited || data.complete === false || summary?.missing || tokens?.partial);
  const coverage = data.note ? "\u672A\u53D6\u5F97\u8BFB\u6570" : data.limited ? "\u5DF2\u8FBE\u8BFB\u53D6\u4E0A\u9650\uFF0C\u53EF\u80FD\u9057\u6F0F\u8BB0\u5F55" : tokens?.lagging ? "\u7D2F\u8BA1\u503C\u5F85\u66F4\u65B0" : partial ? "\u90E8\u5206\u8BB0\u5F55" : external && !tokens?.total ? "\u53EA\u6709\u5355\u6B21\u6570\u636E" : "\u5DF2\u8BFB\u8303\u56F4\u5185\u5B8C\u6574";
  const source = data.sourceLabel || (external === "AGY" ? data.hitLabel ? "AGY \u672C\u5730\u8BB0\u5F55" : "AGY \u72B6\u6001\u884C" : external || (data.persisted ? "OpenCode \u672C\u5730\u5FEB\u7167" : "OpenCode API"));
  const at = !external && summary?.measuredAt > 0 ? summary.measuredAt : data.at;
  return {
    partial,
    coverage,
    source,
    at,
    recent: external ? summary?.hit : summary?.lastHit,
    cumulative: external ? data.sessionHit : summary?.hit
  };
}

// lib/metrics-core/status-bar.mjs
var placeholder = "\u7F13\u5B58 \u2014 \xB7 TPS \u2014";
var format = new Intl.NumberFormat(void 0, { maximumFractionDigits: 1 });
var safeLabel = (label) => String(label).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 46);
function createMetricsBar(host) {
  let target, title, origin, harness, lastAt, lastTicket;
  let desired, delivered, writes = Promise.resolve();
  let armed = false, last, feedbackText, feedbackTimer;
  let fingerprint, stale = false;
  function display(text, detail, visible = true) {
    last = { text, detail, visible };
    const hint = armed ? "\u518D\u70B9\u6253\u5F00\u76D1\u63A7" : "\u70B9\u51FB\u5237\u65B0\uFF0C3 \u79D2\u5185\u518D\u70B9\u6253\u5F00\u76D1\u63A7";
    const tooltip = visible ? [stale && "\u8BFB\u53D6\u5931\u8D25\uFF0C\u4FDD\u7559\u4E0A\u6B21\u8BFB\u6570", detail.slice(0, 208), hint].filter(Boolean).join(" \xB7 ") : detail;
    if (target && harness === "antigravity" && origin === origins.recent) text = "\u6700\u8FD1\u6D3B\u52A8 \xB7 " + text;
    if (visible && feedbackText) text = feedbackText + " \xB7 " + text;
    const patch = { id: "metrics", visible, icon: "gauge", text, tooltip: tooltip.slice(0, 256) };
    desired = patch;
    writes = writes.then(async () => {
      if (desired !== patch) return;
      if (delivered?.visible === visible && delivered.text === text && delivered.tooltip === patch.tooltip) return;
      try {
        await host.call("statusBar.update", patch);
      } catch {
        if (desired !== patch) return;
        await host.call("statusBar.update", patch);
      }
      delivered = patch;
    }).catch(() => {
      delivered = void 0;
    });
    return writes;
  }
  function clear(available = false) {
    if (target || !available) {
      armed = false;
      resetFeedback();
    }
    target = void 0;
    fingerprint = void 0;
    stale = false;
    return display(placeholder, available ? "\u53EF\u5728\u76D1\u63A7\u4E2D\u9009\u62E9\u4F1A\u8BDD" : "", available);
  }
  function matches(scope, id) {
    return !!id && target === sessionKey(scope, id);
  }
  function bind(scope, id, label, mode = "manual") {
    const labelMode = origins[mode];
    if (matches(scope, id)) {
      if (origin === labelMode) return;
      if ([origins.inferred, origins.recent].includes(origin) && (mode === "inferred" || mode === "recent")) {
        const detail = last.detail.startsWith(origin) ? labelMode + last.detail.slice(origin.length) : last.detail;
        origin = labelMode;
        return display(last.text, detail, last.visible);
      }
    }
    armed = false;
    resetFeedback();
    origin = labelMode;
    target = sessionKey(scope, id);
    fingerprint = void 0;
    stale = false;
    harness = scope.harness;
    title = label || id;
    lastAt = -Infinity;
    lastTicket = 0;
    return display(placeholder, origin + " \xB7 " + safeLabel(title));
  }
  function update(scope, id, data, ticket = 0) {
    const at = data.readAt ?? data.at;
    if (!matches(scope, id) || at < lastAt && !(data.external && data.note)) return;
    if (ticket ? ticket < lastTicket : lastTicket && at === lastAt) return;
    lastAt = at;
    if (ticket) lastTicket = ticket;
    fingerprint = measurementKey(data);
    if (!data.persisted) stale = false;
    if (data.warning && data.persisted) stale = true;
    if (!data.persisted && data.session?.title && data.session.title !== id) title = data.session.title;
    const speed2 = data.summary.speed;
    const rate = data.estimate ?? speed2?.tps;
    const hit2 = data.summary.hit;
    const approx = data.estimate != null || speed2?.includesWait || speed2?.approximate;
    const text = (data.external ? data.external + " \xB7 " : "") + "\u7F13\u5B58 " + (Number.isFinite(hit2) ? Number((hit2 * 100).toFixed(1)) + (data.hitNote ? "%*" : "%") : "\u2014") + " \xB7 TPS " + (Number.isFinite(rate) ? (approx ? "\u2248 " : "") + (rate >= 1e15 ? rate.toExponential(1) : format.format(rate)) : "\u2014");
    const { partial, recent: recent2, cumulative, at: measured } = measurementDetails(data);
    const agent = data.external || "OpenCode";
    const label = safeLabel(title);
    const detail = data.note ? [data.note] : [
      data.estimate != null ? "\u751F\u6210\u4E2D\u4F30\u7B97" : data.speedLabel || speed2?.includesWait && "\u542B\u7B49\u5F85",
      Number.isFinite(recent2) && "\u6700\u8FD1 " + rateText(recent2),
      Number.isFinite(cumulative) && (partial ? "\u5DF2\u8BFB " : "\u7D2F\u8BA1 ") + rateText(cumulative),
      partial && "\u90E8\u5206\u5386\u53F2",
      data.hitNote,
      data.restored && "\u5DF2\u6838\u5B9E\u5FEB\u7167",
      measured && "\u91C7\u6837\u4E8E " + clockText(measured),
      data.speedAt && data.speedAt !== measured && "\u901F\u5EA6\u6D4B\u4E8E " + clockText(data.speedAt)
    ];
    return display(text, [origin, agent, label, ...detail].filter(Boolean).join(" \xB7 "));
  }
  function unavailable(scope, id, ticket) {
    if (!matches(scope, id) || ticket && ticket < lastTicket || !last?.visible) return;
    if (ticket) lastTicket = ticket;
    stale = !!fingerprint;
    return display(last.text, stale ? last.detail : [origin, safeLabel(title), "\u672C\u6B21\u8BFB\u53D6\u5931\u8D25\uFF0C\u53EF\u70B9\u51FB\u91CD\u8BD5"].join(" \xB7 "));
  }
  function pending(label) {
    resetFeedback();
    target = void 0;
    fingerprint = void 0;
    stale = armed = false;
    return display("\u7F13\u5B58 \u5F85\u9996\u8F6E \xB7 TPS \u2014", label);
  }
  function resetFeedback() {
    clearTimeout(feedbackTimer);
    feedbackText = void 0;
  }
  function feedback(message, ms) {
    resetFeedback();
    if (!last?.visible) return;
    feedbackText = message;
    if (ms) feedbackTimer = setTimeout(() => feedback(), ms);
    return display(last.text, last.detail, last.visible);
  }
  function arm(value) {
    if (!value) resetFeedback();
    armed = value;
    if (last) void display(last.text, last.detail, last.visible);
  }
  return {
    bind,
    clear,
    matches,
    update,
    pending,
    arm,
    feedback,
    unavailable,
    fingerprint: () => fingerprint,
    stale: () => stale
  };
}

// lib/metrics-core/source.mjs
function shareReads() {
  const pending = /* @__PURE__ */ new Map();
  return (key2, signal, read) => {
    signal.throwIfAborted();
    let entry = pending.get(key2);
    if (!entry || entry.control.signal.aborted) {
      const control = new AbortController();
      entry = { control, readers: 0 };
      pending.set(key2, entry);
      entry.task = Promise.resolve().then(() => read(control.signal)).finally(() => {
        if (pending.get(key2) === entry) pending.delete(key2);
      });
    }
    entry.readers++;
    return new Promise((resolve, reject) => {
      const abort = () => {
        release();
        if (!entry.readers) entry.control.abort();
        reject(signal.reason);
      };
      let live = true;
      function release() {
        if (!live) return false;
        live = false;
        entry.readers--;
        signal.removeEventListener("abort", abort);
        return true;
      }
      signal.addEventListener("abort", abort, { once: true });
      entry.task.then((value) => {
        if (release()) resolve(value);
      }, (error) => {
        if (release()) reject(error);
      });
    });
  };
}

// session-metrics/src/metrics.js
function measurement(message) {
  const { id, type, time } = message;
  const row = { id, type, created: time.created };
  if (type !== "assistant" && type !== "compaction") return row;
  const { model, tokens } = message;
  return {
    ...row,
    model: model?.providerID && (model.id || model.modelID) ? model.providerID + "/" + (model.id || model.modelID) : "?",
    usage: tokens && {
      input: tokens.input,
      read: tokens.cache.read,
      write: tokens.cache.write,
      output: tokens.output,
      reasoning: tokens.reasoning
    },
    first: time.firstToken,
    streamed: time.streamed,
    ...Number.isFinite(time.completed) && time.completed >= time.created && { completed: time.completed },
    ended: time.completed != null || !!message.error || message.status === "completed" || message.status === "failed",
    failed: !!message.error || message.status === "failed" || message.status === "cancelled",
    ...["tool-calls", "unknown"].includes(message.finish) && { intermediate: true },
    terminal: !!message.error || !!message.finish && !["tool-calls", "unknown"].includes(message.finish)
  };
}
function mergeHistory(pages, live) {
  const rows = /* @__PURE__ */ new Map();
  const first = live[0]?.id;
  for (const row of pages) {
    if (row.id === first) break;
    rows.set(row.id, row);
  }
  for (const row of live) rows.set(row.id, row);
  return [...rows.values()];
}
function generationRate(steps) {
  let elapsed = 0;
  let generated = 0;
  let includesWait = false;
  for (const step of steps) {
    if (!step.ended || step.failed || !step.usage || step.streamed == null) return;
    const duration = step.streamed - (step.first ?? step.created);
    if (!Number.isFinite(duration) || duration < 0) return;
    includesWait ||= step.first == null;
    elapsed += duration;
    generated += step.usage.output + step.usage.reasoning;
  }
  if (elapsed > 0 && generated > 0) return { tps: generated * 1e3 / elapsed, includesWait };
}
function turnTiming(steps, speed2) {
  if (!steps.length || !steps.every((s) => s.ended && !s.failed && s.usage)) return;
  const start = steps[0].created;
  const end = steps.at(-1).completed ?? steps.at(-1).streamed;
  const elapsed = end - start;
  const tokens = steps.reduce((n, s) => n + s.usage.output + s.usage.reasoning, 0);
  const timing = {};
  if (speed2 && !speed2.includesWait) timing.generation = speed2.tps;
  if (Number.isFinite(elapsed) && elapsed >= 500 && tokens > 0 && steps.every((s) => s.created >= start && s.created <= end && (s.streamed == null || s.streamed <= end))) {
    timing.turn = tokens * 1e3 / elapsed;
    timing.turnAt = end;
  }
  const first = steps[0].first;
  if (first != null && first >= start && first <= end) timing.ttft = first - start;
  return timing;
}
function recentTurn(rows, running, complete, onTurn) {
  const legacy = !rows.some((row) => row.type === "idle");
  let steps = [];
  let last;
  let bounded = complete;
  let sawInput = false;
  for (const row of rows) {
    if (row.type === "idle" || legacy && ["user", "synthetic"].includes(row.type)) {
      if (steps.length) {
        last = { steps, bounded };
        if (bounded) onTurn?.(steps);
      }
      steps = [];
      bounded = complete || row.type === "idle";
      sawInput = false;
    } else if (!sawInput && ["user", "synthetic"].includes(row.type)) {
      steps = [];
      sawInput = true;
    } else if (row.type === "assistant") {
      steps.push(row);
    }
  }
  const tail = steps.at(-1);
  if (tail?.ended && (!running || tail.terminal)) {
    if (bounded) onTurn?.(steps);
    return { steps, bounded, previous: false };
  }
  return last && { ...last, previous: running || !!tail };
}
function modelReferences(rows, complete) {
  const byModel = /* @__PURE__ */ new Map();
  recentTurn(rows, false, complete, (steps) => {
    const model = steps[0].model;
    if (!model || model === "?" || !steps.every((s) => s.ended && !s.failed && s.model === model)) return;
    const speed2 = generationRate(steps);
    if (speed2) byModel.set(model, { model, ...speed2, at: steps.at(-1).streamed, turnEnd: steps.at(-1).id });
  });
  return [...byModel.values()].sort((a, b) => b.at - a.at).slice(0, 24);
}
function summarize(rows, { model = "", since = -Infinity, until = Infinity, running = false, complete = true } = {}) {
  const totals2 = { input: 0, read: 0, write: 0, output: 0, reasoning: 0 };
  const models = /* @__PURE__ */ new Set();
  let latestModel, lastUsage, measuredAt;
  let missing = 0;
  let compactionTokens = 0;
  let counted = 0;
  let lastHit, lastCallModel, hitChange, ttft;
  let generated = 0, elapsed = 0;
  const recentRates = [];
  const included = (row) => (!model || model === row.model) && row.created >= since && row.created < until;
  const history = /* @__PURE__ */ new Map();
  const turn = recentTurn(rows, running, complete, (steps) => {
    const end = steps.at(-1);
    const at = end.completed ?? end.streamed;
    if (end.intermediate || !Number.isFinite(at) || at < end.created || !steps.every((s) => s.ended && !s.failed && s.usage && included(s))) return;
    const timing = turnTiming(steps, generationRate(steps));
    const read = steps.reduce((n, s) => n + s.usage.read, 0);
    const input = steps.reduce((n, s) => n + s.usage.input + s.usage.read + s.usage.write, 0);
    history.set(end, [at, null, null, timing.turn ?? null, timing.generation ?? null, input ? read / input : null]);
    if (history.size > 32) history.delete(history.keys().next().value);
  });
  for (const row of rows) {
    if (row.type !== "assistant" && row.type !== "compaction") continue;
    models.add(row.model);
    if (row.type === "assistant") latestModel = row.model;
    if (!included(row)) continue;
    if (row.type === "assistant" && (row.ended || row.usage)) {
      lastUsage = row.usage ?? null;
      measuredAt = row.completed ?? row.streamed ?? row.created;
    }
    if (row.type === "assistant" && row.first >= row.created) ttft = row.first - row.created;
    if (!row.usage) {
      if (row.ended) missing++;
      continue;
    }
    counted++;
    if (row.type === "assistant") {
      const denominator = row.usage.input + row.usage.read + row.usage.write;
      const next = denominator > 0 ? row.usage.read / denominator : void 0;
      hitChange = lastCallModel === row.model && lastHit != null && next != null ? next - lastHit : void 0;
      lastHit = next;
      lastCallModel = row.model;
      const duration = row.streamed - (row.first ?? row.created);
      const tokens = row.usage.output + row.usage.reasoning;
      if (row.ended && duration >= 500 && tokens > 0) {
        generated += tokens;
        elapsed += duration;
        if (recentRates.length === 12) recentRates.shift();
        recentRates.push(tokens * 1e3 / duration);
      }
    }
    for (const field of Object.keys(totals2)) {
      totals2[field] += row.usage[field];
      if (row.type === "compaction") compactionTokens += row.usage[field];
    }
    const entry = history.get(row);
    if (entry) {
      entry[1] = lastHit ?? null;
      const input = totals2.input + totals2.read + totals2.write;
      entry[2] = input ? totals2.read / input : null;
    }
  }
  const inputTotal = totals2.input + totals2.read + totals2.write;
  const settled = turn?.bounded && turn.steps.every(included) ? turn.steps : [];
  const speed2 = settled.length ? generationRate(settled) : void 0;
  let turnHit;
  if (settled.length && settled.every((step) => step.ended && step.usage)) {
    const read = settled.reduce((sum, step) => sum + step.usage.read, 0);
    const total = settled.reduce((sum, step) => sum + step.usage.input + step.usage.read + step.usage.write, 0);
    if (total > 0) turnHit = read / total;
  }
  const usage = {
    uncachedInput: totals2.input,
    cacheRead: totals2.read,
    cacheWrite: totals2.write,
    totalInput: inputTotal,
    output: totals2.output,
    reasoning: totals2.reasoning
  };
  return {
    totals: totals2,
    usage,
    lastUsage: lastUsage ?? null,
    inputTotal,
    hit: inputTotal ? totals2.read / inputTotal : void 0,
    missing,
    counted,
    compactionTokens,
    models: [...models].sort(),
    latestModel,
    speed: speed2,
    turnHit,
    previous: !!turn?.previous,
    measuredAt,
    timing: turnTiming(settled, speed2),
    history: [...history.values()].reverse(),
    lastHit,
    hitChange,
    ttft,
    average: elapsed ? generated * 1e3 / elapsed : void 0,
    recentRates
  };
}

// plugins/opencode-metrics/src/collector.mjs
var number = (value) => Number.isFinite(value) && value >= 0;
function project(message) {
  if (typeof message?.id !== "string" || !message.id || message.id.length > 256 || !number(message.time?.created) || typeof message.type !== "string")
    throw new BridgeError("protocol", "OpenCode \u6D88\u606F\u7ED3\u6784\u5DF2\u53D8\u5316\uFF0C\u6682\u505C\u7EDF\u8BA1\u3002");
  const t = message.tokens;
  const usage = t && [t.input, t.output, t.reasoning, t.cache?.read, t.cache?.write].every(number);
  const row = measurement({ ...message, tokens: usage ? t : void 0 });
  if (!number(row.first)) delete row.first;
  if (!number(row.streamed)) delete row.streamed;
  return row;
}
function createCollector() {
  let identity, verified, history = [], complete = false, lastMessage, toolLengths = /* @__PURE__ */ new Map();
  return async function collect(client, id, directory, signal, { fullHistory = true, latestOnly = false, pageLimit = fullHistory ? 100 : 2, seed } = {}) {
    const key2 = directory + "\n" + id;
    const session = identity === key2 ? verified : await verifySession(client, id, directory, signal);
    const base = identity === key2 ? { rows: history, complete } : await seed?.();
    const extend = fullHistory && !base?.complete;
    const previous = !extend && base?.rows || [];
    const existing = new Set(previous.map((row) => row.id));
    const pages = [], cursors = /* @__PURE__ */ new Set();
    let cursor, ended = false, overlap = false, newest;
    for (let page = 0; page < pageLimit; page++) {
      const response = await client("get", `/api/session/${id}/message`, {
        limit: 40,
        ...cursor ? { cursor } : { order: "desc" }
      }, void 0, signal);
      if (!Array.isArray(response.data) || !response.cursor || !Object.hasOwn(response.cursor, "next"))
        throw new BridgeError("protocol", "OpenCode \u5206\u9875\u7ED3\u6784\u5DF2\u53D8\u5316\uFF0C\u6682\u505C\u7EDF\u8BA1\u3002");
      newest ??= response.data[0];
      const rows = response.data.map(project);
      pages.push(...rows);
      overlap = rows.some((row) => existing.has(row.id));
      cursor = response.cursor.next;
      ended = cursor == null;
      const confirmStart = latestOnly && page === 0 && rows.length > 0 && rows.length < 40 && !(overlap && base?.complete) && rows.some((row) => row.type === "assistant" && row.ended);
      if (ended || !confirmStart && (overlap || latestOnly)) break;
      if (cursors.has(cursor)) throw new BridgeError("protocol", "OpenCode \u8FD4\u56DE\u4E86\u91CD\u590D\u7684\u5206\u9875\u6E38\u6807\u3002");
      cursors.add(cursor);
    }
    signal?.throwIfAborted();
    const live = pages.reverse();
    overlap = overlap && existing.has(live[0]?.id);
    const merged = !ended && overlap ? mergeHistory(previous, live) : live;
    const next = merged.slice(-4e3);
    const all = merged.length <= 4e3 && (ended || overlap && base?.complete === true);
    if (newest?.id !== lastMessage || identity !== key2) toolLengths = /* @__PURE__ */ new Map();
    lastMessage = newest?.id;
    let estimate;
    const running = !newest?.error && !newest?.retry && !["completed", "failed", "cancelled"].includes(newest?.status) && (newest?.type === "user" || newest?.type === "assistant" && newest.time.completed == null);
    if (running && newest.type === "assistant" && newest.time.streamed == null && Array.isArray(newest.content)) {
      const tail = newest.content.at(-1);
      if (tail?.type !== "tool" || tail.state?.status === "streaming") {
        const safe = newest.content.filter((part) => ["text", "reasoning"].includes(part.type) && typeof part.text === "string" || part.type === "tool" && part.state && typeof part.state.input === "string");
        const length = generatedLength(safe, toolLengths);
        estimate = streamingSpeed(length, newest.time.created, newest.time.firstToken, Date.now());
      }
    }
    const model = session.model;
    const selectedModel = typeof model === "string" && model.includes("/") ? model : model?.providerID && (model.id || model.modelID) ? model.providerID + "/" + (model.id || model.modelID) : void 0;
    identity = key2;
    verified = { title: session.title, model };
    history = next;
    complete = all;
    return {
      session: { id, title: session.title || id, selectedModel },
      rows: next,
      complete: all,
      running,
      estimate: estimate ?? null,
      summary: summarize(next, { running, complete: all }),
      at: Date.now()
    };
  };
}

// plugins/opencode-metrics/src/source.mjs
function createSource({ clientFactory, locate, checkpoints }) {
  const share = shareReads();
  const collectors = /* @__PURE__ */ new Map();
  return (scope, id, signal, fullHistory = false) => {
    const key2 = sessionKey(scope, id);
    const request = key2 + (fullHistory ? "/history" : "/latest");
    return share(request, signal, async (shared) => {
      const collect = collectors.get(key2)?.collect || createCollector();
      collectors.delete(key2);
      const client = clientFactory(await locate(scope.runtime), scope.directory);
      shared.throwIfAborted();
      const data = await collect(client, id, scope.directory, shared, {
        fullHistory,
        latestOnly: !fullHistory,
        seed: checkpoints && (() => checkpoints.seed(scope, id))
      });
      shared.throwIfAborted();
      if (!collectors.get(key2)?.complete || data.complete) collectors.set(key2, { collect, complete: data.complete });
      if (collectors.size > 24) collectors.delete(collectors.keys().next().value);
      return data;
    });
  };
}

// plugins/opencode-metrics/src/background.mjs
var PERIOD = 1e4;
var MAX_ACTIVE = 5;
var FINAL_DELAYS = [0, 1500, 2500, 6e3];
function startBackground(orca, { clientFactory, locate, checkpoints, onSample, onUnavailable, read = createSource({ clientFactory, locate, checkpoints }), time = Date.now, later = setTimeout, cancel = clearTimeout }) {
  const entries = /* @__PURE__ */ new Map();
  const pending = /* @__PURE__ */ new Set();
  const lifetime = new AbortController();
  const events = /* @__PURE__ */ new Map();
  const eventKey = (workspaceId, id) => JSON.stringify([workspaceId, id]);
  function projectAgents(workspaceId, agents) {
    const counts2 = /* @__PURE__ */ new Map();
    for (const a of agents) if (a.sessionId) counts2.set(a.sessionId, (counts2.get(a.sessionId) || 0) + 1);
    return agents.map((a) => {
      if (!a.sessionId || counts2.get(a.sessionId) !== 1) return a;
      const event = events.get(eventKey(workspaceId, a.sessionId));
      if (!event?.started || time() - event.at >= 6e4 || !Number.isFinite(a.stateStartedAt) || event.started <= a.stateStartedAt) return a;
      return { ...a, state: event.state, stateStartedAt: event.started };
    });
  }
  let focused;
  const cadence = (entry) => sessionKey(entry.scope, entry.id) === focused ? 2500 : PERIOD;
  let all = true;
  let busy = false;
  let timer;
  let wakeAt = Infinity;
  let lastRoster = 0;
  function schedule(at) {
    if (lifetime.signal.aborted || busy || at >= wakeAt) return;
    cancel(timer);
    wakeAt = at;
    timer = later(
      () => {
        wakeAt = Infinity;
        return pump();
      },
      Math.max(0, at - time())
    );
  }
  function transition(entry, active, recheck = false) {
    if (entry.active === active && !recheck) return;
    entry.active = active;
    entry.finalReads = active ? 0 : FINAL_DELAYS.length;
    entry.generation++;
    entry.due = time();
    entry.snapshot = null;
  }
  async function reconcile(refreshAll, ids) {
    const { signal } = lifetime;
    const runtime = (await orca.settings.get()).cliPath || "";
    const { workspaces } = await orca.host.call("workspace.list", void 0, { signal });
    const local = new Map(
      workspaces.filter((ws) => ws.path && (!ws.hostId || ws.hostId === "local")).map((ws) => [ws.id, ws])
    );
    for (const [key2, entry] of entries) {
      if (local.get(entry.scope.workspaceId)?.path !== entry.scope.directory) entries.delete(key2);
    }
    const working = [];
    for (const ws of local.values()) {
      if (!refreshAll && !ids.has(ws.id)) continue;
      const { agents } = await orca.host.call("agents.list", { workspaceId: ws.id }, { signal });
      signal.throwIfAborted();
      const roster = projectAgents(ws.id, agents);
      const scope = scopeFrom({ workspaceId: ws.id }, [ws], roster);
      const candidates = new Map(scope.candidates.filter((a) => a.sessionId).map((a) => [
        sessionKey({ ...scope, runtime, harness: a.harness }, a.sessionId),
        a
      ]));
      for (const agent of candidates.values()) {
        const event = events.get(eventKey(ws.id, agent.sessionId));
        if (event && time() - event.at < 6e4) {
          const row = roster.find((a) => a.sessionId === agent.sessionId && a.agent === agent.harness);
          if (!event.started || !Number.isFinite(row?.stateStartedAt) || event.started >= row.stateStartedAt)
            agent.state = event.state;
        }
      }
      for (const [key2, entry] of entries) {
        if (entry.scope.workspaceId !== ws.id) continue;
        if (!candidates.has(key2)) entries.delete(key2);
        else if (candidates.get(key2).state !== "working") {
          const event = events.get(eventKey(ws.id, entry.id));
          const recheck = event && !event.handled && !entry.finalReads && event.state !== "working";
          if (event) event.handled = true;
          transition(entry, false, recheck);
        }
      }
      for (const agent of candidates.values()) {
        const source = { workspaceId: ws.id, directory: scope.directory, harness: agent.harness, runtime };
        const key2 = sessionKey(source, agent.sessionId);
        if (agent.state === "working") working.push({ scope: source, id: agent.sessionId });
        else if (!entries.has(key2) && checkpoints) {
          const event = events.get(eventKey(ws.id, agent.sessionId));
          const interrupted = (await checkpoints.lookup(source, agent.sessionId))?.pending;
          if (interrupted || event && !event.handled && event.state !== "working") {
            if (event) event.handled = true;
            entries.set(key2, {
              scope: source,
              id: agent.sessionId,
              generation: 0,
              at: 0,
              active: false,
              finalReads: FINAL_DELAYS.length,
              due: time()
            });
          }
        }
      }
    }
    working.sort((a, b) => Number(sessionKey(b.scope, b.id) === focused) - Number(sessionKey(a.scope, a.id) === focused));
    for (const { scope, id } of working) {
      const key2 = sessionKey(scope, id);
      let entry = entries.get(key2);
      if (entry?.active) continue;
      const active = [...entries].filter(([, row]) => row.active);
      if (active.length >= MAX_ACTIVE) {
        if (key2 !== focused) continue;
        entries.delete(active.at(-1)[0]);
      }
      if (!entry) {
        entry = { scope, id, generation: 0, at: 0 };
        entries.set(key2, entry);
      }
      transition(entry, true);
      if (checkpoints) await checkpoints.pending(scope, id);
    }
  }
  async function collect(entry) {
    const generation = entry.generation;
    const started = time();
    const { signal } = lifetime;
    const ticket = checkpoints?.begin();
    if (!entry.active) entry.finalReads--;
    try {
      const data = await read(entry.scope, entry.id, signal);
      signal.throwIfAborted();
      if (generation !== entry.generation || entry.at > started) return;
      if (!entry.active) {
        const tail = data.rows.findLast((row) => row.type === "assistant");
        if (data.running || !tail?.ended || !tail.usage) {
          if (entry.finalReads) return;
          if (data.running || !tail?.ended) {
            onUnavailable?.(entry.scope, entry.id, ticket);
            return;
          }
        }
        await checkpoints?.settle(entry.scope, entry.id, data, ticket, signal);
        if (generation !== entry.generation || signal.aborted) return;
        entry.finalReads = 0;
      }
      entry.snapshot = data;
      entry.at = time();
      onSample?.(entry.scope, entry.id, data, ticket, !entry.active);
    } catch {
      if (generation === entry.generation && !signal.aborted && !entry.finalReads)
        onUnavailable?.(entry.scope, entry.id, ticket);
    } finally {
      if (generation === entry.generation)
        entry.due = time() + (entry.active ? cadence(entry) : FINAL_DELAYS[FINAL_DELAYS.length - entry.finalReads] ?? 0);
    }
  }
  async function pump() {
    if (busy || lifetime.signal.aborted) return;
    busy = true;
    let retryAt = 0;
    try {
      if (all || pending.size || time() - lastRoster >= 6e4 && [...entries.values()].some((e) => e.active)) {
        const refreshAll = all || time() - lastRoster >= 6e4;
        const ids = new Set(pending);
        all = false;
        pending.clear();
        await reconcile(refreshAll, ids);
        if (refreshAll) lastRoster = time();
      }
      if (all || pending.size || lifetime.signal.aborted) return;
      const due = [...entries.values()].filter((e) => (e.active || e.finalReads > 0) && e.due <= time()).sort((a, b) => a.due - b.due)[0];
      if (due) await collect(due);
      const settled = [...entries].filter(([, e]) => !e.active && !e.finalReads).sort((a, b) => b[1].at - a[1].at);
      for (const [key2] of settled.slice(24)) entries.delete(key2);
    } catch {
      all = true;
      retryAt = time() + PERIOD;
    } finally {
      busy = false;
      if (all || pending.size) schedule(Math.max(time() + 100, retryAt));
      else {
        const next = [...entries.values()].filter((e) => e.active || e.finalReads > 0).map((e) => e.due);
        if (next.length) schedule(Math.max(time() + 150, Math.min(...next)));
      }
    }
  }
  schedule(time());
  return {
    projectAgents,
    focus(scope, id) {
      const next = id && sessionKey(scope, id);
      if (next === focused) return;
      focused = next;
      const entry = entries.get(next);
      if (entry?.active) entry.due = Math.min(entry.due, time() + cadence(entry));
      all = true;
      schedule(time());
    },
    changed(event) {
      const ids = statusWorkspaceIds(event);
      if (ids.length && event.sessionId) {
        const state = event.mainAgent?.state ?? event.state;
        const keys2 = ids.map((ws) => eventKey(ws, event.sessionId));
        const received = Number.isFinite(event.receivedAt) ? event.receivedAt : time();
        const stamp = event.mainAgent?.stateStartedAt ?? event.stateStartedAt;
        const started = Number.isFinite(stamp) && stamp > 0 ? stamp : void 0;
        if (!["working", "done", "waiting", "blocked"].includes(state) || keys2.some((key2) => {
          const prior = events.get(key2);
          return prior && (received < prior.received || started < prior.started);
        })) return;
        const change = { received, state, at: time(), started, handled: keys2.some((key2) => {
          const prior = events.get(key2);
          return prior?.handled && prior.state === state && (started ? prior.started === started : prior.received === received);
        }) };
        for (const key2 of keys2) {
          events.delete(key2);
          events.set(key2, change);
          if (events.size > 256) events.delete(events.keys().next().value);
        }
        for (const entry of entries.values()) {
          if (!ids.includes(entry.scope.workspaceId) || entry.id !== event.sessionId) continue;
          if (state !== "working") transition(entry, false);
          else if (!entry.active) {
            entry.generation++;
            entry.finalReads = 0;
            entry.snapshot = null;
          }
        }
      }
      if (ids.length) for (const ws of ids) pending.add(ws);
      else all = true;
      schedule(time() + 100);
    },
    snapshot(scope, id, working) {
      const entry = entries.get(sessionKey(scope, id));
      if (!entry?.snapshot || working !== void 0 && working !== entry.active || entry.finalReads > 0 || entry.active && time() - entry.at > 1500)
        return null;
      return entry.snapshot;
    },
    sampled(scope, id, data) {
      const entry = entries.get(sessionKey(scope, id));
      if (entry?.active) {
        entry.snapshot = data;
        entry.at = time();
        entry.due = entry.at + cadence(entry);
      }
    },
    dispose() {
      lifetime.abort();
      cancel(timer);
      entries.clear();
      events.clear();
    }
  };
}

// lib/metrics-core/checkpoints.mjs
import { createHash as createHash5 } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
var limit = 235 * 1024;
function partition(scope) {
  const path = directoryKey(scope.directory);
  return createHash5("sha256").update(JSON.stringify(["local", scope.runtime || "", scope.workspaceId, path, scope.harness])).digest("hex");
}
function fit(records) {
  while (records.length > 48) records.splice(records.findLastIndex((r) => !r.pending), 1);
  while (Buffer.byteLength(JSON.stringify(JSON.stringify(records))) > limit) {
    const old = records.findLast((r) => r.rows);
    if (old) delete old.rows;
    else records.splice(records.findLastIndex((r) => !r.pending), 1);
  }
}
function createCheckpoints(storage, { prefix, modelReferences: modelReferences2 }) {
  const buckets = /* @__PURE__ */ new Map();
  let queue = Promise.resolve(), sequence = 0;
  const committed = /* @__PURE__ */ new Map();
  async function read(part) {
    const key2 = prefix + part[0];
    if (!buckets.has(key2)) {
      const promise = Promise.resolve(storage.get(key2)).then((raw) => {
        const rows = raw == null ? [] : JSON.parse(raw);
        if (!Array.isArray(rows)) throw Error("\u65E0\u6548\u7684\u6307\u6807\u5FEB\u7167");
        return rows;
      }).catch((err) => {
        buckets.delete(key2);
        throw err;
      });
      buckets.set(key2, promise);
    }
    return { key: key2, rows: await buckets.get(key2) };
  }
  function change(scope, id, fn) {
    const part = partition(scope);
    const job = queue.then(async () => {
      const { key: key2, rows } = await read(part);
      const old = rows.find((row) => row.part === part && row.id === id);
      const next = fn(old);
      if (!next) return;
      const records = [{ ...next, part, id }, ...rows.filter((row) => row !== old)].map((r) => ({ ...r }));
      fit(records);
      await storage.set(key2, JSON.stringify(records));
      buckets.set(key2, Promise.resolve(records));
    });
    queue = job.catch(() => {
    });
    return job;
  }
  async function lookup(scope, id) {
    await queue;
    const part = partition(scope);
    const record = (await read(part)).rows.find((row) => row.part === part && row.id === id);
    if (record?.summary && !record.summary.usage) {
      return { ...record, summary: { ...record.summary, lastHit: void 0, hitChange: void 0 } };
    }
    return record;
  }
  return {
    begin: () => ++sequence,
    lookup,
    async seed(scope, id) {
      const saved = await lookup(scope, id);
      if (saved?.rows) return {
        complete: saved.complete,
        rows: JSON.parse(inflateRawSync(Buffer.from(saved.rows, "base64"), { maxOutputLength: 8 * 1024 * 1024 }))
      };
    },
    async list(scope) {
      await queue;
      const part = partition(scope);
      return (await read(part)).rows.filter((r) => r.part === part);
    },
    pending(scope, id) {
      return change(scope, id, (old) => old?.pending ? null : { ...old, pending: true });
    },
    settle(scope, id, data, ticket, signal) {
      if (data.running) return Promise.resolve();
      return change(scope, id, (old) => {
        if (signal?.aborted) return;
        const identity = partition(scope) + ":" + id;
        if ((committed.get(identity) || 0) > ticket) return;
        const packed = JSON.stringify(data.rows);
        const fingerprint = createHash5("sha256").update(String(data.complete)).update(packed).digest("base64");
        committed.delete(identity);
        committed.set(identity, ticket);
        if (committed.size > 768) committed.delete(committed.keys().next().value);
        if (!old?.pending && old?.fingerprint === fingerprint && old.summary?.usage && Object.hasOwn(old.summary, "lastUsage") && Array.isArray(old.summary.history)) return;
        if (!data.complete && old?.complete && old.tail === data.rows.at(-1)?.id && !old.rows && !old.pending) return;
        const rows = deflateRawSync(packed, { level: 1 }).toString("base64");
        const record = {
          at: old?.fingerprint === fingerprint ? old.at : data.at,
          complete: data.complete,
          tail: data.rows.at(-1)?.id,
          summary: data.summary,
          fingerprint,
          refs: modelReferences2(data.rows, data.complete)
        };
        if (Buffer.byteLength(packed) <= 8 * 1024 * 1024 && rows.length < limit) record.rows = rows;
        return record;
      });
    }
  };
}

// plugins/opencode-metrics/src/checkpoints.mjs
var createCheckpoints2 = (storage) => createCheckpoints(storage, { prefix: "opencode.usage.v1.", modelReferences });

// plugins/opencode-metrics/src/follow-chat.mjs
import { createHash as createHash6 } from "node:crypto";

// lib/metrics-core/focus.mjs
function resolveFocus(context, scope, pin, previous, supports) {
  const rows = scope.candidates;
  const match = (target) => rows.find((row) => row.harness === target.harness && (target.id ? row.sessionId === target.id || !row.sessionId && target.terminal && row.terminalId === target.terminal : target.terminal && row.terminalId === target.terminal));
  if (pin) {
    const row = match(pin);
    return { ...pin, title: row?.title || pin.id, mode: "manual", working: row?.state === "working" };
  }
  if (Object.hasOwn(context, "activeAgent")) {
    const a = context.activeAgent;
    if (a === null) return previous?.mode === "auto" && match(previous) ? previous : void 0;
    if (!supports(a?.agent) || !["chat", "terminal"].includes(a.surface)) return;
    const id = a.providerSessionId;
    if (id != null && (typeof id !== "string" || !/^[\w-]{1,180}$/.test(id))) return;
    const target = { harness: a.agent, id: id || null, chat: a.orcaSessionId, terminal: a.terminalId, mode: "auto" };
    const row = match(target);
    return { ...target, title: row?.title || id || "\u65B0\u5BF9\u8BDD", working: row?.state === "working" };
  }
  if (scope.otherWorking) return;
  let candidate = rows[0], mode = "inferred";
  if (rows.length > 1) {
    const working = rows.filter((row) => row.state === "working");
    if (working.length) {
      if (working.length !== 1 || !working[0].sessionId) return;
      candidate = working[0];
    } else {
      if (!rows.every((row) => ["done", "waiting", "blocked"].includes(row.state) && row.stateStartedAt > 0)) return;
      const latest = Math.max(...rows.map((row) => row.stateStartedAt));
      const recent2 = rows.filter((row) => row.stateStartedAt === latest);
      if (recent2.length !== 1 || !recent2[0].sessionId) return;
      candidate = recent2[0];
      mode = "recent";
    }
  }
  if (!candidate) return;
  return {
    harness: candidate.harness,
    id: candidate.sessionId,
    terminal: candidate.terminalId,
    title: candidate.title,
    working: candidate.state === "working",
    mode,
    ...mode === "recent" && { recentState: candidate.state }
  };
}

// plugins/opencode-metrics/src/follow-chat.mjs
var scopeKey = (s) => "metrics.pin." + createHash6("sha256").update(JSON.stringify([s.workspaceId, directoryKey(s.directory), s.runtime])).digest("hex");
var validId = (id) => typeof id === "string" && /^[\w-]{1,180}$/.test(id);
function followChat(orca, { bar, checkpoints, snapshots: snapshots2, background, read, notify, onReceipt, readExport: readExport2 = exportedReading, makeScope = scopeFrom, observeScope, agyChatFor }) {
  let generation = 0, target, source, context, controller, stopped = false;
  let clickRead, revision = 0;
  let unwatch, prefsKey, pin, ready, writes = Promise.resolve();
  let codexRefresh, settleTimer;
  const verified = /* @__PURE__ */ new Map();
  function cancel() {
    clearTimeout(settleTimer);
    codexRefresh = void 0;
    clickRead?.abort();
    clickRead = void 0;
    unwatch?.();
    unwatch = void 0;
    controller?.abort();
    controller = void 0;
  }
  function clear(available = false) {
    const changed = !!target;
    if (changed) revision++;
    cancel();
    target = source = void 0;
    background.focus();
    void bar.clear(available);
    if (changed && !stopped) notify?.();
  }
  async function display(next, scope, localOnly = false) {
    if (!next) {
      clear(scope.eligible);
      return;
    }
    const current = { workspaceId: scope.workspaceId, directory: scope.directory, runtime: scope.runtime, metricsDirectory: scope.metricsDirectory, harness: next.harness };
    current.nativeAgy = next.harness === "antigravity" && listedNativeAgy(scope, next.id);
    if (current.nativeAgy) current.agyChat = agyChatFor?.(scope.workspaceId, next.id);
    const reasonChanged = next.mode === "recent" && target?.mode === "inferred" || next.mode === "inferred" && target?.mode === "recent";
    const recentStateChanged = target?.recentState !== next.recentState;
    const same = source && sessionKey(current, next.id) === sessionKey(source, target.id) && current.nativeAgy === source.nativeAgy && current.agyChat === source.agyChat && current.metricsDirectory === source.metricsDirectory && (next.mode === target.mode || reasonChanged) && next.chat === target.chat && next.terminal === target.terminal;
    if (!same) {
      revision++;
      cancel();
    }
    source = current;
    target = next;
    if (same && (reasonChanged || recentStateChanged)) notify?.();
    if (!next.id) {
      background.focus();
      void bar.pending(next.title);
      if (!same) notify?.();
      return;
    }
    if (exportedHarness(next.harness)) {
      if (!same) background.focus();
      bar.bind(current, next.id, next.title, next.mode);
      const bindingRevision = revision;
      const refresh = async (changed = false) => {
        if (!stopped && bindingRevision === revision && bar.matches(current, next.id)) {
          let receipt;
          try {
            receipt = await readExport2(current, next.id);
          } catch {
            if (bindingRevision === revision) void bar.unavailable(current, next.id);
            return;
          }
          if (stopped || bindingRevision !== revision || !bar.matches(current, next.id)) return;
          void bar.update(current, next.id, receipt);
          if (changed) onReceipt?.(current, next.id);
        }
      };
      if (!same || !unwatch) {
        if (next.harness === "codex") codexRefresh = () => refresh(true);
        unwatch = watchExport(current, next.id, () => refresh(true), snapshots2);
        refresh();
        if (next.mode !== "manual") notify?.();
      }
      return;
    }
    background.focus(current, next.id);
    bar.bind(current, next.id, next.title, next.mode);
    if (!same && next.mode !== "manual") notify?.();
    if (same && controller) return;
    const own = new AbortController();
    controller = own;
    const { signal } = own;
    try {
      const saved = await checkpoints.lookup(current, next.id);
      signal.throwIfAborted();
      if (saved?.summary) await bar.update(current, next.id, { ...saved, persisted: true });
      signal.throwIfAborted();
      const hot = background.snapshot(current, next.id);
      if (hot) await bar.update(current, next.id, hot);
      const key2 = sessionKey(current, next.id);
      const age = Date.now() - (verified.get(key2) ?? -Infinity);
      if (localOnly || hot && Date.now() - hot.at < 2500 || age < (next.working || saved?.pending ? 2500 : 6e4)) return;
      const ticket = checkpoints.begin();
      const data = await read(current, next.id, signal);
      signal.throwIfAborted();
      verified.delete(key2);
      verified.set(key2, Date.now());
      if (verified.size > 96) verified.delete(verified.keys().next().value);
      background.sampled(current, next.id, data);
      await bar.update(current, next.id, data, ticket);
      if (!data.running && !next.working) await checkpoints.settle(current, next.id, data, ticket, signal);
    } catch {
      if (!signal.aborted) void bar.unavailable(current, next.id);
    } finally {
      if (controller === own) controller = void 0;
    }
  }
  function change(next) {
    ready = observe(next);
    return ready;
  }
  async function observe(next) {
    const ticket = ++generation;
    if (stopped) return;
    if (context?.workspaceId !== next?.workspaceId) {
      observeScope?.(void 0);
      clear();
      prefsKey = pin = void 0;
    }
    context = next;
    if (!next?.workspaceId) {
      clear();
      return;
    }
    const active = next.activeAgent;
    if (!pin && target && active && (active.agent !== target.harness || !metricsHarness(active.agent) || active.providerSessionId !== target.id || active.orcaSessionId && target.chat && active.orcaSessionId !== target.chat)) clear();
    try {
      const [ws, roster, settings] = await Promise.all([
        orca.host.call("workspace.list"),
        orca.host.call("agents.list", { workspaceId: next.workspaceId }),
        orca.settings.get()
      ]);
      if (ticket !== generation || stopped) return;
      const scope = await makeScope(next, ws.workspaces, roster.agents, metricsHarness);
      if (ticket !== generation || stopped) return;
      if (!scope.directory) {
        observeScope?.(void 0);
        clear();
        return;
      }
      scope.runtime = settings.cliPath || "";
      scope.metricsDirectory = settings.metricsDirectory || "";
      observeScope?.(scope);
      const key2 = scopeKey(scope);
      if (prefsKey !== key2) {
        await writes;
        const raw = await orca.storage.get(key2);
        if (ticket !== generation || stopped) return;
        const saved = typeof raw === "string" && raw ? JSON.parse(raw) : null;
        pin = metricsHarness(saved?.harness) && validId(saved?.id) ? saved : void 0;
        prefsKey = key2;
      }
      const prior = source && scopeKey(source) === key2 && target?.mode !== "manual" ? target : void 0;
      const focus = resolveFocus(next, scope, pin, prior, metricsHarness);
      if (!focus && !pin && active && !metricsHarness(active.agent)) {
        clear();
        return;
      }
      void display(focus, scope);
    } catch {
      if (!stopped && ticket === generation && target?.id) void bar.unavailable(source, target.id);
      return false;
    }
  }
  async function setPin(scope, value) {
    if (stopped || context && scope.workspaceId !== context.workspaceId) return false;
    if (value && (!metricsHarness(value.harness) || !validId(value.id))) return false;
    const key2 = scopeKey(scope);
    if (prefsKey === key2 && value && pin?.id === value.id && pin.harness === value.harness && pin.terminal === value.terminal && pin.archived === value.archived) return true;
    ++generation;
    prefsKey = key2;
    pin = value;
    const job = writes.then(() => orca.storage.set(key2, JSON.stringify(value ?? null)));
    writes = job.catch(() => {
    });
    if (value) void display(resolveFocus(context, scope, value, void 0, metricsHarness), scope, true);
    else {
      clear();
      void change(context);
    }
    try {
      await job;
    } catch (error) {
      if (!stopped && prefsKey === key2 && pin === value) {
        prefsKey = pin = void 0;
        clear();
        void change(context);
      }
      throw error;
    }
    return true;
  }
  async function refreshSelected(before) {
    const bound = source, selected = target;
    if (!bound || !selected?.id) return "\u5DF2\u5237\u65B0\u4F1A\u8BDD\u5217\u8868\uFF0C\u518D\u70B9\u53EF\u6253\u5F00\u76D1\u63A7\u3002";
    clickRead?.abort();
    const own = new AbortController();
    clickRead = own;
    try {
      const id = selected.id;
      if (exportedHarness(bound.harness)) {
        const result = await readExport2(bound, id, true);
        own.signal.throwIfAborted();
        await bar.update(bound, id, result);
        onReceipt?.(bound, id);
        if (!result.at) return "\u5DF2\u68C0\u67E5\u5F53\u524D\u4F1A\u8BDD\uFF0C\u5C1A\u65E0\u53EF\u6838\u5B9E\u7684\u8BFB\u6570\u3002";
        return before === bar.fingerprint() ? "\u6682\u65E0\u65B0\u8BFB\u6570" : "\u5DF2\u5237\u65B0\u5F53\u524D\u4F1A\u8BDD\u7684\u6307\u6807";
      }
      const ticket = checkpoints.begin();
      const data = await read(bound, id, own.signal);
      own.signal.throwIfAborted();
      background.sampled(bound, id, data);
      await bar.update(bound, id, data, ticket);
      if (!data.running && !selected.working) await checkpoints.settle(bound, id, data, ticket, own.signal);
      onReceipt?.(bound, id);
      return before === bar.fingerprint() ? "\u6682\u65E0\u65B0\u8BFB\u6570" : "\u5DF2\u5237\u65B0\u5F53\u524D\u4F1A\u8BDD\u7684\u6307\u6807";
    } catch {
      if (!own.signal.aborted) void bar.unavailable(bound, selected.id);
      return own.signal.aborted ? "\u4F1A\u8BDD\u5DF2\u5207\u6362\u3002" : "\u672C\u6B21\u672A\u80FD\u8BFB\u53D6\u5F53\u524D\u4F1A\u8BDD\uFF0C\u518D\u70B9\u53EF\u6253\u5F00\u76D1\u63A7\u3002";
    } finally {
      if (clickRead === own) clickRead = void 0;
    }
  }
  const initial = generation;
  ready = orca.host.call("workspace.readContext").then((next) => {
    if (initial === generation) return change(next);
  }).catch(() => {
  });
  return {
    change,
    setPin,
    refreshSelected,
    revision: () => revision,
    watchStatus: () => unwatch?.status?.() || (target?.working ? "polling" : "idle"),
    rosterChanged(ids, event) {
      if (codexRefresh && ids.includes(source?.workspaceId) && target?.id === event?.sessionId && (event.mainAgent?.state ?? event.state) === "done") {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(codexRefresh, 1e3);
      }
      if (context?.workspaceId && ids.includes(context.workspaceId) && !pin && !Object.hasOwn(context, "activeAgent"))
        void change(context);
    },
    ready: () => ready,
    explicit: (ws) => !!context && context.workspaceId === ws && Object.hasOwn(context, "activeAgent"),
    current: (scope) => source && scopeKey(scope) === scopeKey(source) ? target : void 0,
    mode: (scope) => pin && prefsKey === scopeKey(scope) ? "manual" : "auto",
    settingsChanged() {
      clear();
      prefsKey = pin = void 0;
      void change(context);
    },
    dispose() {
      stopped = true;
      ++generation;
      clear();
    }
  };
}

// plugins/opencode-metrics/src/worker.mjs
function priorRates(records, id, model) {
  const byModel = /* @__PURE__ */ new Map();
  for (const record of records) {
    if (record.id === id) continue;
    for (const ref of record.refs || []) {
      if (model && ref.model !== model) continue;
      if (!byModel.has(ref.model) || byModel.get(ref.model).at < ref.at) byModel.set(ref.model, ref);
    }
  }
  return [...byModel.values()].sort((a, b) => b.at - a.at);
}
async function readMetricScope(host, signal, makeScope) {
  const scope = await readScope(host, signal, metricsHarness, makeScope);
  const seen = /* @__PURE__ */ new Set(), duplicates = /* @__PURE__ */ new Set();
  for (const a of scope.candidates) {
    if (seen.has(a.id)) duplicates.add(a.id);
    seen.add(a.id);
  }
  for (const a of scope.candidates) if (duplicates.has(a.id)) {
    a.id = JSON.stringify([a.harness, a.sessionId, a.terminalId]);
    a.title += " \xB7 " + a.harness;
  }
  const names = /* @__PURE__ */ new Set(), repeatedNames = /* @__PURE__ */ new Set();
  for (const row of scope.candidates) {
    if (names.has(row.title)) repeatedNames.add(row.title);
    names.add(row.title);
  }
  for (const row of scope.candidates) {
    if (repeatedNames.has(row.title)) row.title += " \xB7 " + (row.sessionId || row.terminalId);
  }
  return scope;
}
var stop;
function startMetrics(orca, {
  clientFactory = createClient,
  locate = executable,
  openPanel = openPluginPanel,
  now = () => performance.now()
} = {}) {
  let binding, workspaceId, selected, selectedSession, inflight;
  let controller = new AbortController(), lastData, choosing;
  const handles = [];
  const receiver = manageCodexReceiver(orca);
  const checkpoints = createCheckpoints2(orca.storage);
  const snapshots2 = createCodexSnapshots(orca.storage);
  const bar = createMetricsBar(orca.host);
  const read = createSource({ clientFactory, locate, checkpoints });
  const background = startBackground(orca, {
    read,
    checkpoints,
    onUnavailable: bar.unavailable,
    onSample(source, id, data, ticket, final) {
      void bar.update(source, id, data, ticket);
      if (final && bar.matches(source, id)) receiptChanged(source, id, true);
    }
  });
  void bar.clear();
  const receiptChanged = (source, id, settled = false) => orca.panels.post("export-updated", { workspaceId: source.workspaceId, harness: source.harness, id, settled });
  const native = createNativeAgy(orca, (source, id) => {
    const bound = { ...source, harness: "antigravity" };
    if (bar.matches(bound, id)) void readExport2(bound, id).then((data) => bar.update(bound, id, data));
    receiptChanged(bound, id);
  });
  async function makeScope(ctx, workspaces, agents) {
    await snapshots2.ready;
    agents = background.projectAgents(ctx.workspaceId, agents);
    const scope = scopeFrom(ctx, workspaces, agents, metricsHarness);
    if (!scope.directory || !agents.some((a) => a.agent === "antigravity" && !a.sessionId && !a.terminalId)) return scope;
    return scopeFrom(ctx, workspaces, await native.restoreRoster(ctx.workspaceId, agents), metricsHarness);
  }
  const readExport2 = (source, id, force, panelSignal, older) => native.reading(source, id, exportedReading(source, id, snapshots2, older), force, panelSignal);
  const follow = followChat(orca, {
    bar,
    checkpoints,
    snapshots: snapshots2,
    background,
    read,
    makeScope,
    readExport: readExport2,
    observeScope: native.observe,
    agyChatFor: native.chatFor,
    onReceipt: receiptChanged,
    notify: () => orca.panels.post("focus-changed", {})
  });
  let opening, openIntent, clickNumber = 0;
  function describe(scope) {
    const target = follow.current(scope);
    return {
      mode: follow.mode(scope),
      origin: target?.mode,
      recent: target?.recentState,
      watch: follow.watchStatus(),
      stale: bar.stale(),
      snapshotError: target?.harness === "codex" && snapshots2.failed()
    };
  }
  function invalidate(reset) {
    controller.abort();
    controller = new AbortController();
    inflight = void 0;
    if (reset) {
      binding = selected = selectedSession = lastData = void 0;
    }
    orca.panels.post("invalidated", { localOnly: reset });
  }
  async function view(record, filter) {
    const { source, rows: existingRows, ...data } = record;
    const model = data.summary.models.includes(filter?.model) ? filter.model : "";
    const since = Number.isFinite(filter?.since) ? filter.since : -Infinity;
    let rows = existingRows;
    const legacy = !Object.hasOwn(data.summary, "lastUsage") || !Array.isArray(data.summary.history);
    if ((legacy || model || Number.isFinite(since)) && data.persisted && !rows && data.canFilter) {
      rows = (await checkpoints.seed(source, data.session.id))?.rows;
    }
    if (legacy && rows) data.summary = summarize(rows, { running: data.running, complete: data.complete });
    return { ...data, hasData: true, barBound: bar.matches(source, data.session.id), filtered: rows && summarize(rows, { model, since, running: data.running, complete: data.complete }) };
  }
  async function sample(signal, fullHistory, localOnly, archive, filter, choice, pinChoice, forceRead, expectedWorkspace) {
    const scope = await readMetricScope(orca.host, signal, makeScope);
    signal.throwIfAborted();
    if (expectedWorkspace && expectedWorkspace !== scope.workspaceId) return { scope, error: "\u5DE5\u4F5C\u533A\u5DF2\u5207\u6362\u3002" };
    if (workspaceId !== scope.workspaceId) {
      workspaceId = scope.workspaceId;
      selected = selectedSession = binding = lastData = void 0;
    }
    const settings = await orca.settings.get();
    const runtime = settings.cliPath || "";
    scope.metricsDirectory = settings.metricsDirectory || "";
    await follow.ready();
    signal.throwIfAborted();
    const identity = { ...scope, runtime };
    Object.assign(scope, describe(identity));
    const current = follow.current(identity);
    if (!choice && !archive && current?.archived) archive = { ...current, workspaceId: scope.workspaceId };
    const archives = localOnly || archive ? [] : lastData?.scope.workspaceId === scope.workspaceId ? lastData.archives || [] : [];
    if (scope.directory && (localOnly || archive)) {
      for (const harness of ["opencode", "opencode2"]) {
        for (const r of await checkpoints.list({ ...scope, runtime, harness })) {
          if (r.summary?.counted || r.summary?.missing) archives.push({ id: r.id, harness, model: r.summary.latestModel, at: r.at });
        }
      }
      archives.sort((a, b) => b.at - a.at);
    }
    signal.throwIfAborted();
    if (choice && choice.workspaceId !== scope.workspaceId) return { error: "\u5DE5\u4F5C\u533A\u5DF2\u5207\u6362\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u4F1A\u8BDD\u3002" };
    let agent;
    const archived = archive?.workspaceId === scope.workspaceId && archive && archives.find((a) => a.id === archive.id && a.harness === archive.harness);
    if (!archive && !choice && !current && scope.otherWorking)
      return { scope, archives, error: "\u5DE5\u4F5C\u533A\u5185\u8FD8\u6709\u672A\u80FD\u8BC6\u522B\u7684\u6D3B\u52A8\u4F1A\u8BDD\uFF0C\u53EF\u4ECE\u4E0A\u65B9\u9009\u62E9\u3002" };
    if (!archive && !choice && !current && follow.explicit(scope.workspaceId))
      return { scope, archives, error: "\u5F53\u524D\u6CA1\u6709\u805A\u7126\u7684\u53D7\u652F\u6301\u5BF9\u8BDD\uFF0C\u53EF\u624B\u52A8\u9009\u62E9\u3002" };
    if (archive && !archived) {
      return { scope, archives, error: "\u5DF2\u4FDD\u5B58\u7684\u4F1A\u8BDD\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u3002" };
    }
    if (archived) {
      const known = scope.candidates.find((a) => a.harness === archived.harness && a.sessionId === archived.id);
      agent = { harness: archived.harness, sessionId: archived.id, title: known?.title || archived.id };
    } else if (current && (!choice || !choice.agentId && choice.sessionId && choice.sessionId === current.id)) {
      agent = scope.candidates.find((a) => a.harness === current.harness && (current.id && a.sessionId === current.id || current.terminal && a.terminalId === current.terminal)) || { harness: current.harness, title: current.title };
      if (!current.id && (current.mode === "auto" || !current.terminal)) return { scope, agentId: agent.id, waiting: true, pendingSession: true, references: [] };
      agent = { ...agent, sessionId: current.id };
    } else {
      try {
        agent = selectAgent(
          scope,
          choice?.agentId ?? (choice ? selected : void 0),
          "Orca \u672A\u6307\u660E\u5F53\u524D\u6807\u7B7E\uFF0C\u73B0\u6709\u6D3B\u52A8\u8BB0\u5F55\u4E5F\u65E0\u6CD5\u533A\u5206\u4F1A\u8BDD\u3002\u53EF\u4ECE\u4E0A\u65B9\u9009\u62E9\u3002"
        );
      } catch (error) {
        if (!choice) binding = lastData = void 0;
        return { scope, archives, ...failure(error) };
      }
    }
    signal.throwIfAborted();
    const source = { ...scope, runtime, harness: agent.harness };
    if (choice && !archived) {
      if (choice.agentId && agent.id !== choice.agentId || choice.sessionId && agent.sessionId && agent.sessionId !== choice.sessionId) {
        return { scope, error: "\u4F1A\u8BDD\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u3002" };
      }
      if (selected !== agent.id || selectedSession !== choice.sessionId) {
        lastData = void 0;
      }
      selected = agent.id;
      selectedSession = choice.sessionId;
    }
    binding = archived ? void 0 : agent;
    const id = agent.sessionId || (!exportedHarness(agent.harness) && agent.id === selected ? selectedSession : null);
    const saved = !exportedHarness(agent.harness) && (localOnly || choice) && id ? await checkpoints.lookup(source, id) : void 0;
    signal.throwIfAborted();
    const wantsPin = choice && pinChoice && id;
    async function pinSelected() {
      if (!await follow.setPin(source, {
        id,
        harness: agent.harness,
        terminal: agent.terminalId || null,
        archived: !!archived
      })) throw Error("\u5DE5\u4F5C\u533A\u5DF2\u5207\u6362\u3002");
      Object.assign(scope, describe(identity));
      signal.throwIfAborted();
    }
    if (exportedHarness(agent.harness)) {
      lastData = void 0;
      if (!id) return { scope, agentId: agent.id, pendingSession: true };
      if (wantsPin) await pinSelected();
      signal.throwIfAborted();
      const data2 = await readExport2(source, id, forceRead, signal, fullHistory);
      signal.throwIfAborted();
      await bar.update(source, id, data2);
      signal.throwIfAborted();
      return { scope, agentId: agent.id, session: { id, title: agent.title || id }, ...data2, warning: agent.harness === "codex" ? receiver.warning() : void 0, hasData: !!data2.at };
    }
    const verifyBeforePin = wantsPin && !agent.sessionId && !saved?.summary;
    if (wantsPin && !verifyBeforePin) await pinSelected();
    if (choice && !localOnly && saved?.summary) await bar.update(source, id, { ...saved, persisted: true });
    signal.throwIfAborted();
    if (localOnly) {
      const records = await checkpoints.list(source);
      signal.throwIfAborted();
      const header = {
        scope,
        agentId: agent.id,
        archives,
        archived: !!archived,
        working: agent.state === "working",
        session: id ? { id, title: agent.title || id } : void 0
      };
      if (saved?.summary && (saved.summary.counted || saved.summary.missing)) {
        lastData = {
          ...header,
          source,
          summary: saved.summary,
          complete: saved.complete,
          at: saved.at,
          persisted: true,
          canFilter: !!saved.rows
        };
        await bar.update(source, id, lastData);
        signal.throwIfAborted();
        return view(lastData, filter);
      }
      lastData = void 0;
      if (!choice || !pinChoice || archived) return { ...header, waiting: true, references: priorRates(records, id) };
    }
    if (!id) {
      const client = clientFactory(await locate(runtime), scope.directory);
      const result = await client("get", "/api/session", { directory: scope.directory, limit: 50, archived: false }, void 0, signal);
      return { scope, agentId: agent.id, sessions: (result.data || []).filter((row) => sameDirectory(row.location?.directory, scope.directory)).map((row) => ({ id: row.id, title: row.title || row.id })), error: "\u8BF7\u9009\u62E9\u6B64 OpenCode \u7EC8\u7AEF\u5BF9\u5E94\u7684\u4F1A\u8BDD\u3002" };
    }
    const ticket = checkpoints.begin();
    const previousFull = lastData?.session.id === id && lastData.complete;
    const candidate = !forceRead && !fullHistory && agent.state === "working" && background.snapshot(source, id, true);
    const cached = candidate && (!previousFull || candidate.complete) && candidate;
    let data;
    try {
      if (cached) data = cached;
      else {
        data = await read(source, id, signal, fullHistory);
      }
    } catch (error) {
      signal.throwIfAborted();
      void bar.unavailable(source, id, ticket);
      const saved2 = await checkpoints.lookup(source, id);
      signal.throwIfAborted();
      if (!saved2?.summary) return { scope, agentId: agent.id, ...failure(error) };
      lastData = {
        scope,
        archives,
        source,
        agentId: agent.id,
        session: { id, title: agent.title || id },
        summary: saved2.summary,
        complete: saved2.complete,
        at: saved2.at,
        persisted: true,
        canFilter: !!saved2.rows,
        warning: failure(error).error + " \u5DF2\u663E\u793A\u4E0A\u6B21\u7ED3\u7B97\u3002"
      };
      await bar.update(source, id, lastData);
      signal.throwIfAborted();
      return view(lastData, filter);
    }
    signal.throwIfAborted();
    if (verifyBeforePin) await pinSelected();
    await bar.update(source, id, data, ticket);
    signal.throwIfAborted();
    if (!cached) background.sampled(source, id, data);
    let warning;
    if (!data.running && agent.state !== "working") {
      try {
        await checkpoints.settle(source, id, data, ticket, signal);
      } catch {
        warning = "\u672C\u6B21\u8BFB\u6570\u672A\u80FD\u4FDD\u5B58\uFF0C\u53EF\u91CD\u65B0\u8BFB\u53D6\u5F53\u524D\u4F1A\u8BDD\u3002";
      }
    }
    signal.throwIfAborted();
    const knownModel = data.summary.latestModel || data.session.selectedModel;
    const empty = !data.running && !data.summary.counted && !data.summary.missing;
    const references = !data.summary.speed && (knownModel || empty) ? priorRates(await checkpoints.list(source), id, knownModel) : [];
    signal.throwIfAborted();
    if (empty && data.rows.length === 0) {
      lastData = void 0;
      return { scope, session: data.session, agentId: agent.id, working: agent.state === "working", waiting: true, references };
    }
    lastData = { scope, archives, archived: !!archived, source, agentId: agent.id, working: agent.state === "working", references, warning, ...data };
    return view(lastData, filter);
  }
  const handlePanel = (name, handler) => orca.panels.handle(name, async (...args) => JSON.parse(JSON.stringify(await handler(...args))));
  async function openMonitor() {
    if (opening) return opening;
    const task = (async () => {
      const ctx = await orca.host.call("workspace.readContext");
      if (!ctx?.workspaceId) return "\u8BF7\u5148\u9009\u62E9\u672C\u673A\u5DE5\u4F5C\u533A\u3002";
      const intent = { workspaceId: ctx.workspaceId, token: ++clickNumber };
      openIntent = intent;
      try {
        if (!await openPanel("local.opencode-metrics", "metrics")) throw Error("\u8BF7\u4ECE\u53F3\u4FA7\u680F\u6253\u5F00\u300C\u7F13\u5B58\u4E0E\u901F\u5EA6\u300D\u3002");
        if (openIntent === intent) orca.panels.post("open-monitor", {});
        return "\u5DF2\u6253\u5F00\u7F13\u5B58\u4E0E\u901F\u5EA6";
      } catch (error) {
        if (openIntent === intent) openIntent = void 0;
        throw error;
      }
    })();
    opening = task;
    try {
      return await task;
    } finally {
      if (opening === task) opening = void 0;
    }
  }
  let armed, expiry, clickQueue = Promise.resolve(), disposed = false;
  function disarm() {
    clearTimeout(expiry);
    armed = void 0;
    bar.arm(false);
  }
  function clickBar() {
    const clicked = now();
    const action = clickQueue.then(async () => {
      const ctx = await orca.host.call("workspace.readContext");
      if (!ctx?.workspaceId || disposed) return {};
      const before = bar.fingerprint();
      const observed = await follow.change(ctx);
      if (disposed || (await orca.host.call("workspace.readContext"))?.workspaceId !== ctx.workspaceId) return {};
      const key2 = JSON.stringify([ctx.workspaceId, follow.revision()]);
      if (armed?.key === key2 && clicked - armed.clicked <= 3e3) {
        disarm();
        return { result: openMonitor() };
      }
      clearTimeout(expiry);
      const press = armed = { key: key2, clicked };
      expiry = setTimeout(disarm, 3e3);
      bar.arm(true);
      bar.feedback("\u6B63\u5728\u5237\u65B0");
      const result = (observed === false ? Promise.resolve("\u672C\u6B21\u672A\u80FD\u6838\u5B9E\u4F1A\u8BDD\uFF0C\u518D\u70B9\u53EF\u6253\u5F00\u76D1\u63A7\u3002") : follow.refreshSelected(before)).then(async (message) => {
        if (armed === press && !disposed && key2 === JSON.stringify([ctx.workspaceId, follow.revision()])) {
          await bar.feedback(message === "\u5DF2\u5237\u65B0\u5F53\u524D\u4F1A\u8BDD\u7684\u6307\u6807" ? "\u5DF2\u5237\u65B0" : message.startsWith("\u5DF2\u5237\u65B0\u4F1A\u8BDD\u5217\u8868") ? "\u5F85\u9009\u4F1A\u8BDD" : message === "\u6682\u65E0\u65B0\u8BFB\u6570" ? message : bar.stale() ? "\u8BFB\u53D6\u5931\u8D25\uFF0C\u4FDD\u7559\u65E7\u503C" : "\u6682\u672A\u53D6\u5F97\u65B0\u8BFB\u6570", 1800);
        }
        return message;
      });
      return { result };
    });
    clickQueue = action.catch(() => {
    });
    return action.then((a) => a.result || "\u8BF7\u5148\u9009\u62E9\u672C\u673A\u5DE5\u4F5C\u533A\u3002");
  }
  handles.push(
    orca.commands.register("metrics.click", clickBar),
    orca.commands.register("metrics.open", openMonitor),
    handlePanel("take-open", async () => {
      const ctx = await orca.host.call("workspace.readContext");
      if (!openIntent || openIntent.workspaceId !== ctx?.workspaceId) return { refresh: false };
      return { refresh: true, ...openIntent };
    }),
    handlePanel("auto", async (input, context) => {
      const scope = await readMetricScope(orca.host, context.signal, makeScope);
      if (!scope.directory || input?.workspaceId !== scope.workspaceId) return { error: "\u5DE5\u4F5C\u533A\u5DF2\u53D8\u5316\u3002" };
      scope.runtime = (await orca.settings.get()).cliPath || "";
      await follow.setPin(scope, void 0);
      selected = selectedSession = void 0;
      return { ok: true };
    }),
    handlePanel("sample", async (input, context) => {
      if (input?.fromBar) {
        if (!openIntent || input.token !== openIntent.token || input.workspaceId !== openIntent.workspaceId)
          return { claimed: true };
        openIntent = void 0;
      }
      if (input?.choice || input?.fromBar) {
        controller.abort();
        controller = new AbortController();
      } else if (inflight) return { busy: true };
      const signal = AbortSignal.any([controller.signal, context.signal]);
      const task = sample(signal, input?.fullHistory === true, input?.localOnly === true, input?.archive, input?.filter, input?.choice, input?.pin !== false, input?.fromBar === true, input?.workspaceId);
      inflight = task;
      if (input?.choice) choosing = task;
      try {
        const result = await task;
        if (result.scope && result.session && result.scope.workspaceId === workspaceId)
          result.scope.stale = bar.stale();
        return result;
      } catch (error) {
        return signal.aborted ? { cancelled: true } : failure(error);
      } finally {
        if (inflight === task) inflight = void 0;
        if (choosing === task) choosing = void 0;
      }
    }),
    handlePanel("filter", async (input) => {
      const data = lastData;
      if (!data || input?.sessionId && (data.session.id !== input.sessionId || data.scope.workspaceId !== input.workspaceId || data.agentId !== input.agentId)) return { loading: true };
      return view(data, input);
    }),
    orca.events.on("workspace.changed", (event) => {
      if (openIntent && event?.context?.workspaceId !== openIntent.workspaceId) openIntent = void 0;
      background.changed();
      void follow.change(event?.context);
      if (workspaceId && event?.context?.workspaceId === workspaceId) {
        orca.panels.post("roster-changed", {});
        return;
      }
      invalidate(true);
    }),
    orca.settings.onDidChange(() => {
      void receiver.configure();
      background.changed();
      follow.settingsChanged();
      invalidate(true);
    }),
    orca.events.on("agent.status.changed", (event) => {
      native.status(event);
      background.changed(event);
      const ids = statusWorkspaceIds(event);
      follow.rosterChanged(ids, event);
      if (ids.length && workspaceId && !ids.includes(workspaceId)) return;
      const matches = event.sessionId && binding?.sessionId ? event.sessionId === binding.sessionId : event.terminalId && event.terminalId === binding?.terminalId;
      if (!matches) {
        orca.panels.post("roster-changed", {});
        return;
      }
      if (!choosing) invalidate(false);
    }),
    handlePanel("roster", async (_, context) => {
      const scope = await readMetricScope(orca.host, context.signal, makeScope);
      return { ...scope, ...describe({ ...scope, runtime: (await orca.settings.get()).cliPath || "" }) };
    })
  );
  return () => {
    disposed = true;
    clearTimeout(expiry);
    native.dispose();
    void receiver.dispose();
    follow?.dispose();
    background.dispose();
    controller.abort();
    handles.forEach((handle) => handle.dispose());
  };
}
function activate(orca) {
  stop = startMetrics(orca);
}
function deactivate() {
  stop?.();
  stop = void 0;
}
export {
  deactivate,
  activate as default,
  startMetrics
};
