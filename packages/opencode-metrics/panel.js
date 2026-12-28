// lib/panel.mjs
var host = window.orca;
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, action, disabled = false) {
  const node = element("button", text);
  node.type = "button";
  node.disabled = disabled;
  node.addEventListener("click", action);
  return node;
}
function choices(label, entries, value, change) {
  const node = element("label", label), select2 = element("select");
  for (const item of entries) {
    const option = element("option", item.title);
    option.value = item.id;
    select2.append(option);
  }
  select2.value = value || "";
  select2.addEventListener("change", () => change(select2.value));
  node.append(select2);
  return node;
}
function definitions(entries) {
  const dl = element("dl");
  for (const [label, value] of entries) {
    const row = element("div");
    row.append(element("dt", label), element("dd", value));
    dl.append(row);
  }
  return dl;
}
var numeric = (value) => Number.isFinite(value) ? new Intl.NumberFormat(void 0, { maximumFractionDigits: 1 }).format(value) : "\u2014";
var percent = (value) => Number.isFinite(value) ? numeric(value * 100) + "%" : "\u2014";

// plugins/opencode-metrics/src/token-table.mjs
var integer = (n) => Number.isSafeInteger(n) && n >= 0 ? n : null;
function openCodeCounts(u) {
  if (!u) return;
  const { input, read, write, output, reasoning } = u;
  const add = (...values) => values.some((v) => integer(v) === null) ? null : integer(values.reduce((a, b) => a + b, 0));
  return { input: add(input, read, write), cached: integer(read), output: add(output, reasoning) };
}
function tokenTable(state) {
  const { summary } = state;
  const tokens = state.external ? state.tokens : {
    current: openCodeCounts(summary.lastUsage),
    total: summary.counted ? openCodeCounts(summary.totals) : null,
    partial: !state.complete || !!summary.missing,
    source: "opencode"
  };
  const { current, total, partial, source } = tokens || {};
  const rows = [["\u8F93\u5165", "input"], ["\u7F13\u5B58\u547D\u4E2D", "cached"], ["\u8F93\u51FA", "output"]].map(([label, k]) => [label, integer(current?.[k]), integer(total?.[k])]);
  const notes = [];
  if (source === "statusLine") notes.push("\u6309 AGY \u72B6\u6001\u884C\u539F\u503C\u5C55\u793A\uFF0C\u8F93\u5165\u662F\u5426\u542B\u7F13\u5B58\u672A\u6807\u660E\u3002");
  else notes.push("\u7F13\u5B58\u547D\u4E2D\u5DF2\u8BA1\u5165\u8F93\u5165\u3002");
  if (source === "opencode") notes.push("\u8F93\u51FA\u542B\u63A8\u7406\u3002");
  if (partial) notes.push("\u4EC5\u7EDF\u8BA1\u5DF2\u8BFB\u53D6\u4E14\u6709\u7528\u91CF\u7684\u8BB0\u5F55\u3002");
  if (tokens?.lagging) notes.push("\u4F1A\u8BDD\u7D2F\u8BA1\u53D6\u81EA\u4E0A\u6B21\u672C\u5730\u8BB0\u5F55\uFF0C\u53EF\u80FD\u5C1A\u672A\u5305\u542B\u6700\u8FD1\u8BF7\u6C42\u3002");
  if (rows.some((row) => row.includes(null))) notes.push("\u2014 \u8868\u793A\u5C1A\u65E0\u53EF\u9760\u8BA1\u6570\u3002");
  return {
    columns: ["Token", source === "gemini" ? "\u6700\u8FD1\u56DE\u590D" : "\u6700\u8FD1\u8BF7\u6C42", partial ? "\u5DF2\u8BFB\u5C0F\u8BA1" : "\u4F1A\u8BDD\u7D2F\u8BA1"],
    rows,
    note: notes.join("")
  };
}

// lib/metrics-core/reading.mjs
var origins = { auto: "\u5BBF\u4E3B\u9009\u4E2D", inferred: "\u6839\u636E\u5DE5\u4F5C\u533A\u63A8\u5B9A", recent: "\u6700\u8FD1\u6709\u6D3B\u52A8\u7684\u4F1A\u8BDD", manual: "\u624B\u52A8\u56FA\u5B9A" };
var watchers = {
  watching: "\u672C\u5730\u6587\u4EF6\u76D1\u542C\u5DF2\u8FDE\u63A5",
  partial: "\u90E8\u5206\u76D1\u542C\u4E0D\u53EF\u7528",
  manual: "\u9700\u624B\u52A8\u5237\u65B0",
  events: "\u8DDF\u968F\u72B6\u6001\u4E8B\u4EF6",
  export: "\u7B49\u5F85\u7528\u91CF\u5BFC\u51FA",
  polling: "\u8FD0\u884C\u65F6\u5B9A\u65F6\u8BFB\u53D6",
  idle: "\u7A7A\u95F2\u65F6\u7B49\u5F85\u72B6\u6001\u4E8B\u4EF6"
};
var clockText = (at) => Number.isFinite(at) && at > 0 ? new Date(at).toLocaleString() : "\u2014";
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

// plugins/opencode-metrics/src/reading-panel.mjs
var milliseconds = (ms) => ms < 1e3 ? numeric(ms) + " \u6BEB\u79D2" : numeric(ms / 1e3) + " \u79D2";
function contextPanel(state) {
  const { used, limit } = state.context || {};
  if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(limit) || limit <= 0) return [];
  const section = element("section", null, "context-use");
  const heading = element("div", null, "row spread");
  heading.append(element("h2", "\u4E0A\u4E0B\u6587"), element("strong", percent(used / limit)));
  const progress = element("progress");
  progress.max = limit;
  progress.value = Math.min(used, limit);
  progress.setAttribute("aria-label", "\u6700\u8FD1\u4E00\u6B21\u4E0A\u62A5\u7684\u4E0A\u4E0B\u6587\u5360\u7528");
  const note = "\u5DF2\u7528 " + numeric(used) + " / " + numeric(limit) + " \xB7 " + (used > limit ? "\u8D85\u51FA " + numeric(used - limit) : "\u5269\u4F59 " + numeric(limit - used));
  progress.setAttribute("aria-valuetext", note);
  section.append(heading, progress, element("small", note));
  return [section];
}
function timingPanel(state, result = state.summary) {
  const timing = state.timing || result?.timing;
  if (state.external === "AGY") return [];
  const rows = [];
  const previous = result?.previous ? "\u4E0A\u8F6E" : "";
  if (Number.isFinite(timing?.generation) && state.estimate != null)
    rows.push([previous + "\u751F\u6210\u901F\u5EA6", numeric(timing.generation) + " TPS"]);
  if (Number.isFinite(timing?.turn) && (!state.external || result.speed?.tps !== timing.turn || timing.generation != null))
    rows.push([previous + "\u56DE\u5408\u5E73\u5747\uFF08\u542B\u7B49\u5F85\uFF09", "\u2248 " + numeric(timing.turn) + " TPS"]);
  if (Number.isFinite(timing?.ttft))
    rows.push([previous + "\u9996\u5B57\u5EF6\u8FDF", milliseconds(timing.ttft)]);
  if (!rows.length) return [];
  const section = element("section", null, "timing");
  section.append(definitions(rows));
  return [section];
}
function diagnosticPanel(state, open) {
  const details = element("details", null, "metrics-health");
  details.open = open;
  const { source, coverage, at } = measurementDetails(state);
  const { origin, watch, stale, snapshotError } = state.scope || {};
  const rows = [
    ["\u6570\u636E\u6765\u6E90", source],
    ["\u4F1A\u8BDD\u5339\u914D", origins[origin] || "\u5F85\u786E\u8BA4"],
    ["\u81EA\u52A8\u66F4\u65B0", watchers[watch] || "\u5F85\u786E\u8BA4"],
    ["\u6700\u8FD1\u91C7\u6837", clockText(at)],
    ["\u6570\u636E\u5B8C\u6574\u6027", coverage]
  ];
  if (state.restored) rows.push(["\u672C\u5730\u5FEB\u7167", "\u5DF2\u6838\u5B9E\u5E76\u6062\u590D"]);
  if (snapshotError) rows.push(["\u5FEB\u7167\u5B58\u53D6", "\u6682\u4E0D\u53EF\u7528"]);
  if (stale || state.warning && state.persisted) rows.push(["\u4E0A\u6B21\u5237\u65B0", "\u8BFB\u53D6\u5931\u8D25\uFF0C\u4FDD\u7559\u65E7\u503C"]);
  if (!state.context && state.external !== "AGY") rows.push(["\u4E0A\u4E0B\u6587", "\u672A\u53D6\u5F97\u53EF\u9760\u7684\u7A97\u53E3\u548C\u7528\u91CF"]);
  if (state.external === "Codex" && !state.timing?.generation)
    rows.push(["\u751F\u6210\u901F\u5EA6", "\u7F3A\u5C11\u72EC\u7ACB\u7684\u751F\u6210\u533A\u95F4"]);
  if (state.speedAt && state.speedAt !== at) rows.push(["\u901F\u5EA6\u91C7\u6837", clockText(state.speedAt)]);
  details.append(element("summary", "\u6307\u6807\u72B6\u6001"), definitions(rows));
  return details;
}
function historyPanel(state, open, loadOlder, narrowed = false) {
  const opencode = !state.external;
  const result = state.filtered || state.summary;
  const rows = (opencode ? result.history : state.history) || [];
  const partial = opencode && (!state.complete || result.missing);
  if (!opencode && state.external !== "Codex" || !rows.length && !state.moreHistory) return [];
  const section = element("section", null, "turn-history");
  section.append(element("h2", narrowed ? "\u7B5B\u9009\u5185\u7684\u5B8C\u6574\u56DE\u5408" : "\u5DF2\u5B8C\u6210\u56DE\u5408"));
  function table(entries) {
    const table2 = element("table");
    const header = table2.createTHead().insertRow();
    for (const label of ["\u7ED3\u675F\u65F6\u95F4", "\u672B\u6B21", partial ? "\u5DF2\u8BFB" : "\u7D2F\u8BA1", "\u2248 TPS"]) header.append(element("th", label));
    const body = table2.createTBody();
    for (const [at, hit, total, tps, generation, turnHit] of entries) {
      const row = body.insertRow();
      const time = new Date(at);
      const pad = (n) => String(n).padStart(2, "0");
      const date = element("th", pad(time.getMonth() + 1) + "-" + pad(time.getDate()));
      date.scope = "row";
      date.title = time.toLocaleString();
      date.append(element("br"), pad(time.getHours()) + ":" + pad(time.getMinutes()));
      row.append(date, element("td", percent(hit)), element("td", percent(total)), element("td", numeric(tps)));
      if (opencode) {
        const extra = body.insertRow().insertCell();
        extra.colSpan = 4;
        extra.textContent = "\u6574\u8F6E\u547D\u4E2D " + percent(turnHit) + " \xB7 \u751F\u6210 " + numeric(generation) + " TPS";
      }
    }
    return table2;
  }
  if (rows.length) {
    const total = partial ? "\u5DF2\u8BFB\u53EA\u7EDF\u8BA1\u5DF2\u53D6\u5F97\u7684\u7528\u91CF" : "\u7D2F\u8BA1\u622A\u81F3\u8BE5\u8F6E";
    section.append(table(rows.slice(0, 1)), element("small", "\u672B\u6B21\u4E3A\u6700\u540E\u4E00\u6B21\u8BF7\u6C42\u547D\u4E2D\u7387\uFF0C" + total + "\u3002\u5E73\u5747 TPS \u542B\u7B49\u5F85\u3002"));
  }
  if (rows.length > 1 || state.moreHistory) {
    const details = element("details");
    details.open = open;
    details.append(element("summary", rows.length > 1 ? "\u66F4\u65E9\u7684 " + (rows.length - 1) + " \u8F6E" : "\u67E5\u627E\u66F4\u65E9\u56DE\u5408"));
    if (rows.length > 1) details.append(table(rows.slice(1)));
    if (state.moreHistory) details.append(button("\u8865\u8BFB\u66F4\u65E9\u56DE\u5408", loadOlder));
    details.append(element("small", "\u6700\u591A\u4FDD\u7559 32 \u8F6E\u3002\u53EA\u5217\u80FD\u6838\u5B9E\u7684\u56DE\u5408\uFF0C\u8BB0\u5F55\u53EF\u80FD\u4E0D\u8FDE\u7EED\u3002"));
    section.append(details);
  }
  return [section];
}

// plugins/opencode-metrics/src/panel.mjs
var main = document.getElementById("main");
var selection = document.getElementById("selection");
var filters = document.getElementById("filters");
var latest;
var model = "";
var since = -Infinity;
var signature = "";
var archive;
var statusOpen = false;
var historyOpen = false;
var models = choices("\u6A21\u578B", [{ id: "", title: "\u5168\u90E8\u6A21\u578B" }], "", (value) => {
  model = value;
  void applyFilter();
});
var dayLabel = element("label", "\u8D77\u59CB\u65E5\u671F");
var day = element("input");
day.type = "date";
day.addEventListener("change", () => {
  since = day.value ? (/* @__PURE__ */ new Date(day.value + "T00:00:00")).getTime() : -Infinity;
  void applyFilter();
});
dayLabel.append(day);
filters.append(models, dayLabel);
function currentFilter() {
  return { model, since: Number.isFinite(since) ? since : null };
}
function resetFilter() {
  model = "";
  since = -Infinity;
  day.value = "";
  models.querySelector("select").value = "";
}
async function applyFilter() {
  const generation = epoch;
  const filter = currentFilter();
  try {
    const result = await host.plugin.request("filter", {
      ...filter,
      sessionId: latest.session.id,
      workspaceId: latest.scope.workspaceId,
      ...latest.agentId && { agentId: latest.agentId }
    });
    if (generation === epoch && filter.model === model && filter.since === currentFilter().since && result.hasData) show(result);
  } catch {
    main.replaceChildren(element("p", "\u7B5B\u9009\u672A\u5B8C\u6210\uFF0C\u8BF7\u91CD\u8BD5\u3002", "bubble"));
  }
}
function select(agentId, sessionId) {
  archive = void 0;
  resetFilter();
  return refresh(false, true, { workspaceId: latest.scope.workspaceId, agentId, ...sessionId && { sessionId } });
}
function readSelected(fullHistory = false, preferSnapshot = false, pin = false) {
  return refresh(fullHistory, preferSnapshot || !!archive, {
    workspaceId: latest.scope.workspaceId,
    ...latest.agentId && { agentId: latest.agentId },
    ...latest.session?.id && { sessionId: latest.session.id }
  }, { pin });
}
function show(state) {
  latest = state;
  draw();
}
function usageTable(state) {
  const { columns, rows, note } = tokenTable(state);
  const section = element("section", null, "token-usage");
  const table = element("table");
  table.setAttribute("aria-label", "\u5F53\u524D\u4F1A\u8BDD Token \u7528\u91CF");
  const header = table.createTHead().insertRow();
  for (const title of columns) {
    const th = element("th", title);
    th.scope = "col";
    header.append(th);
  }
  const body = table.createTBody();
  for (const [label, now, sum] of rows) {
    const tr = body.insertRow();
    const th = element("th", label);
    th.scope = "row";
    tr.append(th, element("td", numeric(now)), element("td", numeric(sum)));
  }
  section.append(table, element("small", note));
  return section;
}
function draw() {
  const state = latest || {};
  historyOpen = main.querySelector(".turn-history details")?.open ?? historyOpen;
  statusOpen = main.querySelector(".metrics-health")?.open ?? statusOpen;
  const nextSignature = JSON.stringify([state.scope?.workspaceId, state.scope?.candidates, state.agentId, state.sessions, state.archives, state.scope?.mode, state.scope?.origin, state.scope?.recent, state.session?.id, archive]);
  if (nextSignature !== signature) {
    signature = nextSignature;
    selection.replaceChildren();
    if (state.scope?.mode === "manual") {
      selection.append(button("\u6062\u590D\u81EA\u52A8\u8DDF\u968F", async () => {
        const result2 = await host.plugin.request("auto", { workspaceId: state.scope.workspaceId });
        if (result2.ok) {
          archive = void 0;
          resetFilter();
          void refresh(false, true);
        }
      }));
    }
    if (state.scope?.mode === "auto" && state.session?.id)
      selection.append(button("\u56FA\u5B9A\u5F53\u524D\u4F1A\u8BDD", () => readSelected(false, true, true)));
    if (state.scope?.candidates?.length) {
      selection.append(choices(
        "\u76D1\u63A7\u4F1A\u8BDD",
        [{ id: "", title: "\u8BF7\u9009\u62E9" }, ...state.scope.candidates],
        state.agentId,
        (value) => {
          if (value) void select(value);
        }
      ));
      const recent = state.scope.recent === "done" ? "\u6700\u8FD1\u5B8C\u6210\u7684\u4F1A\u8BDD" : "\u6700\u8FD1\u7B49\u5F85\u8F93\u5165\u7684\u4F1A\u8BDD";
      const match = state.scope.recent ? "\u81EA\u52A8\u663E\u793A" + recent : origins[state.scope.origin];
      selection.append(element("small", match ? match + "\u3002\u624B\u52A8\u9009\u62E9\u4F1A\u56FA\u5B9A\u5E95\u680F\u8BFB\u6570\u3002" : "\u624B\u52A8\u9009\u62E9\u4F1A\u56FA\u5B9A\u672C\u5DE5\u4F5C\u533A\u7684\u5E95\u680F\u8BFB\u6570\u3002"));
    }
    if (state.sessions?.length) selection.append(choices(
      "\u7EC8\u7AEF\u5BF9\u5E94\u7684\u4F1A\u8BDD",
      [{ id: "", title: "\u8BF7\u9009\u62E9" }, ...state.sessions],
      "",
      (value) => {
        if (value) void select(state.agentId, value);
      }
    ));
    if (state.archives?.length) selection.append(choices(
      "\u5DF2\u4FDD\u5B58\u7684\u4F1A\u8BDD",
      [
        { id: "", title: "\u5F53\u524D\u9009\u62E9" },
        ...state.archives.map((r) => ({ id: JSON.stringify([r.harness, r.id]), title: [r.harness, r.model, r.id, new Date(r.at).toLocaleString()].filter(Boolean).join(" \xB7 ") }))
      ],
      archive ? JSON.stringify([archive.harness, archive.id]) : "",
      (value) => {
        const [harness, id] = value ? JSON.parse(value) : [];
        archive = id ? { harness, id, workspaceId: state.scope.workspaceId } : void 0;
        resetFilter();
        if (archive) void readSelected(false, true, true);
        else void refresh(false, true, { workspaceId: state.scope.workspaceId });
      }
    ));
  }
  filters.hidden = !state.hasData || state.canFilter === false;
  if (state.loading) {
    main.replaceChildren(element("p", "\u6B63\u5728\u8BFB\u53D6\u2026", "quiet"));
    return;
  }
  if (state.error) {
    main.replaceChildren(element("p", state.error, "bubble"));
    if (!state.scope) main.append(button("\u91CD\u65B0\u8FDE\u63A5", () => refresh(false, true)));
    else if (state.agentId && !state.sessions) main.append(button("\u91CD\u65B0\u8BFB\u53D6\u5F53\u524D\u4F1A\u8BDD", () => readSelected()));
    return;
  }
  if (state.external) {
    const nodes2 = [element("p", state.external + " \xB7 " + state.session.title, "quiet source")];
    if (state.warning) nodes2.push(element("p", state.warning, "bubble"));
    const history = historyPanel(state, historyOpen, () => readSelected(true));
    if (state.note) nodes2.push(element("p", state.note), ...history);
    else {
      const numbers2 = element("div", null, "numbers");
      for (const [label, value] of [
        [state.hitLabel || "\u6700\u8FD1\u8BF7\u6C42\u547D\u4E2D\u7387", percent(state.summary.hit) + (state.hitNote ? "*" : "")],
        ...Number.isFinite(state.sessionHit) ? [["\u4F1A\u8BDD\u7D2F\u8BA1\u547D\u4E2D\u7387", percent(state.sessionHit)]] : [],
        [state.speedLabel, state.summary.speed ? "\u2248 " + numeric(state.summary.speed.tps) : "\u2014"]
      ]) {
        const item = element("div", label);
        item.append(element("strong", value));
        numbers2.append(item);
      }
      nodes2.push(numbers2, ...history, ...contextPanel(state), usageTable(state), ...timingPanel(state));
      if (state.hitNote) nodes2.push(element("small", "* " + state.hitNote));
      if (state.speedAt != null) nodes2.push(element("small", "\u901F\u5EA6\u6D4B\u91CF\u4E8E " + new Date(state.speedAt).toLocaleString()));
    }
    nodes2.push(button("\u5237\u65B0\u5F53\u524D\u4F1A\u8BDD", () => readSelected()), diagnosticPanel(state, statusOpen));
    main.replaceChildren(...nodes2);
    return;
  }
  if (state.pendingSession) {
    main.replaceChildren(element("p", "\u7B49\u5F85\u9996\u8F6E\u3002Orca \u63D0\u4F9B\u4F1A\u8BDD\u7F16\u53F7\u540E\u4F1A\u81EA\u52A8\u8BFB\u53D6\u3002", "quiet"));
    return;
  }
  if (state.waiting) {
    const rows = (state.references || []).map((ref) => [ref.model, (ref.includesWait ? "\u2248 " : "") + numeric(ref.tps) + " TPS" + (ref.includesWait ? "\uFF08\u542B\u7B49\u5F85\uFF09" : "")]);
    const nodes2 = [
      element("p", state.session?.title || "OpenCode \u7EC8\u7AEF", "quiet"),
      element("p", "\u8FD9\u6761\u4F1A\u8BDD\u8FD8\u6CA1\u6709\u672C\u5730\u5FEB\u7167\u3002\u65E7\u5BF9\u8BDD\u53EF\u4EE5\u76F4\u63A5\u8BFB\u53D6\u3002\u65B0\u5BF9\u8BDD\u7684\u7F13\u5B58\u547D\u4E2D\u7387\u5F85\u9996\u8F6E\u6709\u6548\u8BA1\u6570\u3002")
    ];
    if (rows.length) nodes2.push(element("h2", state.session?.selectedModel ? "\u4E0A\u6B21\u540C\u6A21\u578B TPS" : "\u540C\u4E00\u5DE5\u4F5C\u533A\u5404\u6A21\u578B\u4E0A\u6B21 TPS"), definitions(rows));
    nodes2.push(button(state.session ? "\u8BFB\u53D6\u5F53\u524D\u4F1A\u8BDD" : "\u9009\u62E9\u7EC8\u7AEF\u5BF9\u5E94\u7684\u4F1A\u8BDD", () => readSelected()));
    main.replaceChildren(...nodes2);
    return;
  }
  if (!state.hasData) {
    main.replaceChildren(element("p", "\u7B49\u5F85\u4F1A\u8BDD\u3002", "quiet"));
    return;
  }
  const selectNode = models.querySelector("select");
  const available = state.summary.models || [];
  const modelKey = JSON.stringify(available);
  if (selectNode.dataset.models !== modelKey) {
    selectNode.dataset.models = modelKey;
    selectNode.replaceChildren(...[{ id: "", title: "\u5168\u90E8\u6A21\u578B" }, ...available.map((id) => ({ id, title: id }))].map((item) => {
      const node = element("option", item.title);
      node.value = item.id;
      return node;
    }));
    if (!available.includes(model)) model = "";
    selectNode.value = model;
  }
  const result = state.filtered || state.summary;
  const nodes = [element("p", [state.scope.name, state.session.title].filter(Boolean).join(" \xB7 "), "quiet source")];
  if (state.persisted) nodes.push(element("small", "\u672C\u5730\u7ED3\u7B97\u5FEB\u7167 \xB7 " + new Date(state.at).toLocaleString()));
  if (state.warning) nodes.push(element("p", state.warning, "bubble"));
  const numbers = element("div", null, "numbers");
  const liveMatches = (!model || state.summary.latestModel === model) && since === -Infinity;
  const live = liveMatches ? state.estimate : null;
  const speed = live ?? result.speed?.tps;
  const speedText = speed == null ? "\u2014" : `${live != null || result.speed?.includesWait ? "\u2248 " : ""}${numeric(speed)}`;
  const narrowed = !!model || since !== -Infinity;
  for (const [label, value] of [
    [narrowed ? "\u7B5B\u9009\u547D\u4E2D\u7387" : !state.complete || result.missing ? "\u5DF2\u8BFB\u547D\u4E2D\u7387" : "\u4F1A\u8BDD\u7D2F\u8BA1\u547D\u4E2D\u7387", percent(result.hit)],
    [live != null ? "\u751F\u6210\u4E2D TPS" : result.speed?.includesWait ? "\u6B65\u9AA4\u5747\u901F\uFF08\u542B\u7B49\u5F85\uFF09" : result.previous ? "\u4E0A\u8F6E\u751F\u6210 TPS" : "\u751F\u6210 TPS", speedText]
  ]) {
    const item = element("div", label);
    item.append(element("strong", value));
    numbers.append(item);
  }
  nodes.push(numbers, ...historyPanel(state, historyOpen, null, narrowed), ...contextPanel(state), usageTable(state), ...timingPanel(state, result));
  if (!model && state.references?.length) nodes.push(definitions(state.references.map((r) => ["\u4E0A\u6B21\u540C\u6A21\u578B \xB7 " + r.model, numeric(r.tps) + " TPS" + (r.includesWait ? "\uFF08\u542B\u7B49\u5F85\uFF09" : "")])));
  if (!state.archived) nodes.push(button("\u5237\u65B0\u5F53\u524D\u4F1A\u8BDD", () => readSelected()));
  if (!state.complete) {
    nodes.push(element("p", "\u5F53\u524D\u7EDF\u8BA1\u4EC5\u6DB5\u76D6\u5DF2\u8BFB\u53D6\u90E8\u5206\u3002", "bubble"));
    if (!state.archived) nodes.push(button("\u8BFB\u53D6\u66F4\u591A\u5386\u53F2\uFF08\u6700\u591A 4,000 \u6761\uFF09", () => readSelected(true)));
  }
  if (result.missing) nodes.push(element("p", `${result.missing} \u4E2A\u5DF2\u7ED3\u675F\u6B65\u9AA4\u672A\u4E0A\u62A5\u7528\u91CF\uFF0C\u672A\u8BA1\u5165\u3002`, "quiet"));
  if (narrowed) nodes.push(element("h2", "\u7B5B\u9009\u8303\u56F4\u660E\u7EC6"));
  nodes.push(definitions([
    ["\u672A\u7F13\u5B58\u8F93\u5165", numeric(result.totals.input)],
    ...narrowed ? [["\u7F13\u5B58\u8BFB\u53D6", numeric(result.totals.read)]] : [],
    ["\u7F13\u5B58\u5199\u5165", numeric(result.totals.write)],
    ["\u975E\u63A8\u7406\u8F93\u51FA", numeric(result.totals.output)],
    ["\u63A8\u7406", numeric(result.totals.reasoning)],
    ["\u5DF2\u77E5\u8C03\u7528", numeric(result.counted)],
    [result.previous ? "\u4E0A\u8F6E\u7ED3\u7B97\u547D\u4E2D\u7387" : "\u7ED3\u7B97\u56DE\u5408\u547D\u4E2D\u7387", percent(result.turnHit)],
    ["\u6700\u8FD1\u8C03\u7528\u547D\u4E2D\u7387", percent(result.lastHit)],
    ["\u540C\u6A21\u578B\u547D\u4E2D\u7387\u53D8\u5316", Number.isFinite(result.hitChange) ? numeric(result.hitChange * 100) + " \u4E2A\u767E\u5206\u70B9" : "\u2014"],
    ...result.timing?.ttft == null ? [["\u6700\u8FD1\u8C03\u7528\u9996\u5B57\u5EF6\u8FDF", result.ttft == null ? "\u2014" : numeric(result.ttft / 1e3) + " \u79D2"]] : [],
    ["\u52A0\u6743\u5E73\u5747 TPS", numeric(result.average)]
  ]));
  if (result.recentRates.length) {
    const spark = element("div", null, "spark"), max = Math.max(...result.recentRates);
    spark.setAttribute("role", "img");
    spark.setAttribute("aria-label", `\u6700\u8FD1 ${result.recentRates.length} \u6B21\u8C03\u7528 TPS\uFF1A${result.recentRates.map(numeric).join("\uFF0C")}`);
    for (const rate of result.recentRates) {
      const bar = element("span");
      bar.style.height = rate / max * 100 + "%";
      bar.title = numeric(rate) + " TPS";
      spark.append(bar);
    }
    nodes.push(element("p", "\u6700\u8FD1\u8C03\u7528\u901F\u5EA6", "quiet"), spark);
  }
  nodes.push(element("p", "\u7F13\u5B58\u7387 = \u7F13\u5B58\u8BFB\u53D6 \xF7\uFF08\u672A\u7F13\u5B58\u8F93\u5165 + \u7F13\u5B58\u8BFB\u53D6 + \u7F13\u5B58\u5199\u5165\uFF09\u3002\u2248 TPS \u4E3A\u4F30\u7B97\u503C\uFF0C\u751F\u6210\u4E2D\u6309\u5B57\u7B26\u6298\u7B97\uFF0C\u7ED3\u675F\u540E\u6309\u4E0A\u62A5 Token \u7ED3\u7B97\u3002", "quiet"));
  nodes.push(element("small", "\u66F4\u65B0\u4E8E " + new Date(state.at).toLocaleTimeString()), diagnosticPanel(state, statusOpen));
  main.replaceChildren(...nodes);
}
var timer;
var rosterTimer;
var active;
var epoch = 0;
var settling = 0;
var settlingId;
function clear() {
  epoch++;
  clearTimeout(timer);
  clearTimeout(rosterTimer);
  rosterTimer = void 0;
  active?.abort();
  active = void 0;
}
async function refresh(fullHistory = false, localOnly = false, choice, options = {}) {
  clear();
  if (document.hidden) return;
  const generation = epoch;
  active = new AbortController();
  try {
    const next = await host.plugin.request("sample", {
      fullHistory,
      localOnly,
      ...options,
      ...archive && { archive },
      ...choice && { choice },
      filter: currentFilter()
    }, { signal: active.signal, timeoutMs: 12e4 });
    if (generation !== epoch) return;
    if (next.claimed) return refresh(false, true);
    if (next.busy || next.cancelled) {
      timer = setTimeout(() => refresh(fullHistory, localOnly), 300);
      return;
    }
    show(next);
    if (next.session?.id !== settlingId || next.working || !next.running) settling = 0;
    settlingId = next.session?.id;
    if (next.working || next.running && settling++ < 2) timer = setTimeout(refresh, 2500);
    else if (next.error && !next.scope) timer = setTimeout(() => refresh(false, true), 3e4);
  } catch {
    if (generation === epoch) {
      show({ error: "\u65E0\u6CD5\u8FDE\u63A5\u6307\u6807\u670D\u52A1\uFF0C\u7A0D\u540E\u91CD\u8BD5\u3002" });
      timer = setTimeout(() => refresh(false, true), 3e4);
    }
  }
}
host.plugin.on("invalidated", (event) => {
  if (event.localOnly) {
    archive = void 0;
    resetFilter();
  }
  settling = 0;
  clear();
  show({ loading: true });
  if (!document.hidden) timer = setTimeout(() => refresh(false, !!archive || event.localOnly), 80);
});
host.plugin.on("roster-changed", () => {
  if (document.hidden || rosterTimer) return;
  const generation = epoch;
  rosterTimer = setTimeout(async () => {
    rosterTimer = void 0;
    try {
      const scope = await host.plugin.request("roster");
      if (generation !== epoch || !latest?.scope || latest.scope.workspaceId !== scope.workspaceId) return;
      const current = scope.candidates.find((row) => row.id === latest.agentId);
      const previous = latest.scope.candidates?.find((row) => row.id === latest.agentId && latest.agentId);
      if (latest.agentId && (!current || current.state !== previous?.state) || !latest.agentId && !scope.mixed && scope.candidates.length === 1) {
        void refresh(false, true);
        return;
      }
      show({ ...latest, scope });
    } catch {
    }
  }, 250);
});
var opening = 0;
async function openMonitor(initial = false) {
  if (document.hidden) return;
  const at = opening;
  let intent;
  try {
    intent = await host.plugin.request("take-open");
  } catch {
  }
  if (document.hidden) return;
  if (intent?.refresh) {
    if (opening === intent.token) return;
    opening = intent.token;
    archive = void 0;
    resetFilter();
    await refresh(false, false, void 0, { fromBar: true, token: intent.token, workspaceId: intent.workspaceId });
  } else if (initial && at === opening && !active) await refresh(false, true);
}
host.plugin.on("open-monitor", () => void openMonitor());
host.plugin.on("export-updated", (event) => {
  if (!document.hidden && latest?.scope?.workspaceId === event.workspaceId && latest.session?.id === event.id && latest.scope.candidates.some((c) => c.id === latest.agentId && c.harness === event.harness))
    void refresh(false, event.settled || !latest.working && !latest.running);
});
host.plugin.on("focus-changed", () => {
  if (document.hidden || latest?.scope?.mode === "manual" || !latest || !active) return;
  archive = void 0;
  resetFilter();
  void refresh(false, true);
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clear();
  else void openMonitor(true);
});
window.addEventListener("pagehide", clear);
void openMonitor(true);
