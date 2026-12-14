// QA Intelligence Agent UI. Plain JavaScript, no build step.
// All user data is rendered with DOM APIs / textContent (never innerHTML) so pasted text cannot inject markup.
// To add an input field: add a column to SCHEMA below, to TABLES in AI/server.js and to ALIASES in AI/utilities/loaders.js.
(function () {
  "use strict";

  const STORAGE_KEY = "qaAgentDraft.v1";
  const PRIORITIES = ["P1", "P2", "P3", "P4"];
  const STATUSES = ["Pass", "Fail", "Blocked", "Not Run"];

  const SCHEMA = {
    requirements: {
      label: "Requirements",
      hint: "Use Import Word to upload your user story documents (.docx or .doc), one story per document. Nothing is listed until you pick a story or search. Separate acceptance criteria with a semicolon or a new line.",
      idKey: "req_id",
      idPrefix: "REQ-",
      defaults: { priority: "P3" },
      columns: [
        { key: "req_id", label: "Req ID", type: "text", required: true, width: 90 },
        { key: "module", label: "Module", type: "text", required: true, list: "modules", width: 130 },
        { key: "description", label: "Description", type: "textarea", required: true, width: 240 },
        { key: "priority", label: "Priority", type: "select", options: PRIORITIES, width: 80 },
        { key: "platform", label: "Platform", type: "text", width: 140 },
        { key: "acceptance_criteria", label: "Acceptance criteria", type: "textarea", width: 380 },
      ],
    },
    testCases: {
      label: "Test Cases",
      hint: "Nothing is listed until you pick a story or search. A test case sits with the story named in Linked req.",
      idKey: "tc_id",
      idPrefix: "TC-",
      defaults: { priority: "P3", last_status: "Not Run" },
      columns: [
        { key: "tc_id", label: "TC ID", type: "text", required: true, width: 90 },
        { key: "title", label: "Title", type: "textarea", required: true, width: 220 },
        { key: "pre_condition", label: "Pre-condition", type: "textarea", width: 200 },
        { key: "steps", label: "Steps", type: "textarea", width: 300 },
        { key: "expected_result", label: "Expected result", type: "textarea", width: 260 },
        { key: "module", label: "Module", type: "text", list: "modules", width: 130 },
        { key: "priority", label: "Priority", type: "select", options: PRIORITIES, width: 80 },
        { key: "linked_req", label: "Linked req", type: "text", list: "reqs", width: 110 },
        { key: "last_status", label: "Last status", type: "select", options: STATUSES, width: 100 },
      ],
    },
    executions: {
      label: "Execution Results",
      hint: "Optional: one row per test run. The latest run per test case decides pass/fail.",
      idKey: null,
      defaults: { status: "Pass" },
      columns: [
        { key: "tc_id", label: "TC ID", type: "text", required: true, list: "tcs", width: 100 },
        { key: "cycle", label: "Cycle / build", type: "text", width: 130 },
        { key: "status", label: "Status", type: "select", options: STATUSES, width: 100 },
        { key: "defect_id", label: "Defect ID", type: "text", width: 100 },
        { key: "executed_on", label: "Run date", type: "text", placeholder: "YYYY-MM-DD", width: 130 },
        { key: "duration_min", label: "Duration (min)", type: "number", width: 110 },
      ],
    },
  };
  const DATA_TABLES = Object.keys(SCHEMA);
  const TABS = [...DATA_TABLES, "story", "change", "bot", "results"];
  const TAB_LABELS = { story: "User Story", change: "Requirement Change", bot: "Risk Bot", results: "Results" };
  const MAX_BOT_MESSAGES = 30; // the chat keeps only the latest messages in this browser

  const state = {
    tab: "requirements",
    data: { requirements: [], testCases: [], executions: [] },
    out: null, // drafts from the last run (see "drafted test cases")
    change: { fields: { reqId: "", description: "", acceptanceCriteria: "" }, running: false, error: "", result: null, out: null },
    feedback: emptyFeedback(),
    view: { results: "overview", change: "changes", rtm: "all", story: "", caseQuery: "", req: "", reqQuery: "", storyQuery: "", draftType: "all", savedStory: "", showIssues: false }, // An empty story or req pick shows nothing until the user filters. storyQuery filters drafted cases on the User Story tab. showIssues is off until the user asks to check.
    bot: { messages: [], input: "", fields: { module: "", platform: "", priority: "" }, running: false },
    defectEdits: {}, // defect draft id -> { severity, actualResult } typed by the user
    story: { fields: { story: "", acceptanceCriteria: "", module: "", platform: "", priority: "P3" }, running: false, error: "", out: null, derived: false, criteria: [], requirement: null },
    result: null,
    running: false,
    runError: "",
    status: { mode: "heuristic", llmEnabled: false },
  };

  // ---------- helpers ----------
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v === false || v === null || v === undefined) return;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    });
    children.flat().forEach((c) => {
      if (c === null || c === undefined || c === false) return;
      el.append(c.nodeType ? c : document.createTextNode(String(c)));
    });
    return el;
  }
  const $ = (id) => document.getElementById(id);
  const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0);

  function newRow(table) {
    const spec = SCHEMA[table];
    const row = {};
    spec.columns.forEach((c) => {
      row[c.key] = spec.defaults && spec.defaults[c.key] !== undefined ? spec.defaults[c.key] : "";
    });
    if (spec.idKey) {
      const used = state.data[table]
        .map((r) => parseInt(String(r[spec.idKey]).replace(/\D+/g, ""), 10))
        .filter((n) => Number.isFinite(n));
      row[spec.idKey] = `${spec.idPrefix}${String((used.length ? Math.max(...used) : 0) + 1).padStart(3, "0")}`;
    }
    return row;
  }

  // A row counts as empty when every free-text column is blank (select columns always carry a default).
  function isEmptyRow(table, row) {
    return SCHEMA[table].columns.filter((c) => c.type !== "select").every((c) => !String(row[c.key] || "").trim());
  }
  const filledRows = (table) => state.data[table].filter((r) => !isEmptyRow(table, r));

  function normalizeRows(table, rows) {
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => r && typeof r === "object")
      .map((r) => {
        const out = {};
        SCHEMA[table].columns.forEach((c) => {
          let v = r[c.key] === undefined || r[c.key] === null ? "" : String(r[c.key]);
          if (c.type === "select" && !c.options.includes(v)) v = (SCHEMA[table].defaults || {})[c.key] || c.options[0];
          out[c.key] = v;
        });
        return out;
      });
  }

  // ---------- persistence ----------
  let saveTimer = null;
  function writeDraft() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ data: state.data, story: state.story.fields, change: state.change.fields, feedback: state.feedback, bot: { messages: state.bot.messages.slice(-MAX_BOT_MESSAGES), fields: state.bot.fields } }));
    } catch (error) {
      // Storage can be unavailable (private mode); the app still works without a draft.
    }
  }
  function saveDraft() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(writeDraft, 300);
    clearTimeout(workspaceTimer);
    workspaceTimer = setTimeout(() => saveWorkspace(), 1500);
  }

  // A second copy of the stories and test cases is kept on this computer (AI/data/saved), so they survive a cleared
  // or different browser. It is never sent anywhere else and is not written before the saved copy has been read.
  let workspaceTimer = null;
  let workspaceReady = false;
  const savedNote = (text) => {
    const el = $("saved-note");
    if (el) el.textContent = text;
  };
  async function saveWorkspace() {
    if (!workspaceReady) return;
    clearTimeout(workspaceTimer);
    const { requirements, testCases, executions } = state.data;
    try {
      // Once the saved copy has been read, an empty workspace means the user cleared everything on purpose.
      const result = await api("/api/workspace", { requirements, testCases, executions, clear: !requirements.length && !testCases.length && !executions.length });
      if (result.saved) {
        const at = new Date(result.savedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        savedNote(`Saved at ${at}: ${result.counts.requirements} stories, ${result.counts.testCases} test cases.`);
      } else {
        savedNote("");
      }
    } catch (error) {
      savedNote(`Not saved to this computer: ${error.message}`);
    }
  }
  // The Save button and the save-selected-test-cases button: write everything now instead of waiting.
  function saveNow() {
    clearTimeout(saveTimer);
    writeDraft();
    return saveWorkspace();
  }
  // Do not lose edits made in the last 300 ms when the tab is reloaded or closed.
  window.addEventListener("pagehide", writeDraft);
  function loadDraft() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (!saved) return;
      DATA_TABLES.forEach((t) => {
        state.data[t] = normalizeRows(t, saved.data && saved.data[t]);
      });
      Object.keys(state.story.fields).forEach((k) => {
        if (saved.story && typeof saved.story[k] === "string") state.story.fields[k] = saved.story[k];
      });
      Object.keys(state.change.fields).forEach((k) => {
        if (saved.change && typeof saved.change[k] === "string") state.change.fields[k] = saved.change[k];
      });
      const b = saved.bot;
      if (b && typeof b === "object") {
        state.bot.messages = (Array.isArray(b.messages) ? b.messages : [])
          .filter((m) => m && (m.role === "user" || m.role === "bot") && typeof m.text === "string")
          .slice(-MAX_BOT_MESSAGES);
        Object.keys(state.bot.fields).forEach((k) => {
          if (b.fields && typeof b.fields[k] === "string") state.bot.fields[k] = b.fields[k];
        });
      }
      const f = saved.feedback;
      if (f && typeof f === "object") {
        ["shown", "accepted", "edited", "rejected"].forEach((k) => (state.feedback[k] = Number.isFinite(f[k]) ? f[k] : 0));
        state.feedback.rejectedTitles = Array.isArray(f.rejectedTitles) ? f.rejectedTitles.filter((t) => typeof t === "string").slice(-500) : [];
      }
    } catch (error) {
      // Ignore a corrupt draft.
    }
  }

  // ---------- validation ----------
  function validate() {
    const errors = {};
    const warnings = {};
    const bad = new Set();
    const reqIds = new Set(filledRows("requirements").map((r) => r.req_id.trim()));
    const tcIds = new Set(filledRows("testCases").map((r) => r.tc_id.trim()));
    DATA_TABLES.forEach((table) => {
      errors[table] = [];
      warnings[table] = [];
      const spec = SCHEMA[table];
      const seen = new Map();
      state.data[table].forEach((row, i) => {
        if (isEmptyRow(table, row)) return;
        spec.columns.forEach((c) => {
          if (c.required && !String(row[c.key] || "").trim()) {
            errors[table].push(`Row ${i + 1}: "${c.label}" is required.`);
            bad.add(`${table}:${i}:${c.key}`);
          }
        });
        if (spec.idKey && row[spec.idKey].trim()) {
          const id = row[spec.idKey].trim();
          if (seen.has(id)) {
            errors[table].push(`Row ${i + 1}: duplicate ${spec.columns.find((c) => c.key === spec.idKey).label} "${id}".`);
            bad.add(`${table}:${i}:${spec.idKey}`);
            bad.add(`${table}:${seen.get(id)}:${spec.idKey}`);
          } else {
            seen.set(id, i);
          }
        }
        if (table === "testCases") {
          const unknown = row.linked_req.split(/[,;|]/).map((s) => s.trim()).filter((s) => s && !reqIds.has(s));
          if (unknown.length) warnings[table].push(`Row ${i + 1}: linked requirement ${unknown.join(", ")} is not in the Requirements tab.`);
        }
        if (table === "executions" && row.tc_id.trim() && !tcIds.has(row.tc_id.trim())) {
          warnings[table].push(`Row ${i + 1}: test case "${row.tc_id.trim()}" is not in the Test Cases tab.`);
        }
      });
    });
    if (!filledRows("requirements").length) errors.requirements.push("Add at least one requirement.");
    if (!filledRows("testCases").length) errors.testCases.push("Add at least one test case.");
    return { errors, warnings, bad };
  }

  // ---------- chrome: banner, tabs, global actions ----------
  function renderBanner() {
    const banner = $("mode-banner");
    banner.className = `mode-banner${state.status.llmEnabled ? " llm" : ""}`;
    banner.textContent = state.status.llmEnabled
      ? `LLM mode (${state.status.mode}): data you run is sent to the configured endpoint. Use anonymised, client-approved data only.`
      : "Offline mode: no data leaves this computer.";
  }

  function renderTabs() {
    const { errors } = validate();
    const nav = $("tabs");
    nav.replaceChildren();
    TABS.forEach((tab) => {
      const isData = DATA_TABLES.includes(tab);
      const count = isData ? filledRows(tab).length : null;
      const hasError = isData && errors[tab].length > 0;
      nav.append(
        h(
          "button",
          { class: "tab", role: "tab", "aria-selected": String(state.tab === tab), onclick: () => switchTab(tab) },
          isData ? SCHEMA[tab].label : TAB_LABELS[tab],
          isData ? h("span", { class: `badge${hasError ? " error" : ""}` }, hasError ? "!" : count) : null
        )
      );
    });
    nav.append(
      h("span", { class: "spacer" }),
      h("button", { class: "btn", id: "save-button", title: "Save your stories and test cases now", onclick: saveNow }, "Save"),
      h("button", { class: "btn danger", onclick: clearAll }, "Clear all"),
      h("button", { class: "btn primary", id: "run-button", onclick: runAgent, disabled: state.running }, state.running ? "Running..." : "Run QA Agent")
    );
  }

  function switchTab(tab) {
    state.tab = tab;
    render();
  }

  function render() {
    renderBanner();
    renderTabs();
    ["data", "story", "change", "bot", "results"].forEach((p) => ($(`panel-${p}`).hidden = true));
    if (DATA_TABLES.includes(state.tab)) {
      $("panel-data").hidden = false;
      renderDataPanel(state.tab);
    } else if (state.tab === "story") {
      $("panel-story").hidden = false;
      renderStory();
    } else if (state.tab === "change") {
      $("panel-change").hidden = false;
      renderChange();
    } else if (state.tab === "bot") {
      $("panel-bot").hidden = false;
      renderBot();
    } else {
      $("panel-results").hidden = false;
      renderResults();
    }
  }

  // ---------- data tables ----------
  function datalistOptions() {
    const modules = new Set();
    ["requirements", "testCases"].forEach((t) => filledRows(t).forEach((r) => r.module.trim() && modules.add(r.module.trim())));
    return {
      modules: [...modules].sort(),
      reqs: filledRows("requirements").map((r) => r.req_id.trim()).filter(Boolean),
      tcs: filledRows("testCases").map((r) => r.tc_id.trim()).filter(Boolean),
    };
  }
  function refreshDatalists() {
    const options = datalistOptions();
    Object.keys(options).forEach((name) => {
      let list = $(`dl-${name}`);
      if (!list) {
        list = h("datalist", { id: `dl-${name}` });
        document.body.append(list);
      }
      list.replaceChildren(...options[name].map((v) => h("option", { value: v })));
    });
  }

  function cellControl(table, col, rowIndex, value) {
    const common = { "data-table": table, "data-row": String(rowIndex), "data-key": col.key, "aria-label": `${col.label}, row ${rowIndex + 1}` };
    let el;
    if (col.type === "textarea") {
      el = h("textarea", { ...common, rows: "2" });
    } else if (col.type === "select") {
      el = h("select", common, col.options.map((o) => h("option", { value: o }, o)));
      el.dataset.value = value; // colours the status pill (see styles.css)
    } else {
      el = h("input", { ...common, type: col.type === "number" ? "number" : "text", min: col.type === "number" ? "0" : false, placeholder: col.placeholder || false, list: col.list ? `dl-${col.list}` : false });
    }
    el.value = value;
    return el;
  }

  const clipText = (value, max) => {
    const text = String(value || "").replace(/\s+/g, " ").trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };
  const linkIds = (value) => String(value || "").split(/[,;|]/).map((s) => s.trim()).filter(Boolean);

  // Every word in the box must appear somewhere in the row. Matching is not case-sensitive.
  function matchesQuery(query, parts) {
    const words = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    const hay = parts.map((p) => String(p || "").toLowerCase()).join("\n");
    return words.every((word) => hay.includes(word));
  }

  // Rebuild the open tab without jumping back to the top, and keep the caret in a search box.
  function rerender(focusId, caret) {
    const y = window.scrollY;
    render();
    window.scrollTo(0, y);
    if (!focusId) return;
    const el = document.getElementById(focusId);
    if (!el) return;
    el.focus();
    if (typeof caret === "number" && el.setSelectionRange) {
      const pos = Math.min(caret, el.value.length);
      try { el.setSelectionRange(pos, pos); } catch (error) { /* some inputs have no caret */ }
    }
  }

  function filterBar({ selectId, selectLabel, options, picked, searchId, searchLabel, query, shown, total, onPick, onQuery, onClear, idle = "all" }) {
    const picker = h("select", { id: selectId, "aria-label": selectLabel }, options.map((o) => h("option", { value: o.value }, o.label)));
    picker.value = picked;
    picker.addEventListener("change", () => onPick(picker.value));
    const search = h("input", { type: "search", id: searchId, placeholder: searchLabel, "aria-label": searchLabel });
    search.value = query || "";
    search.addEventListener("input", () => onQuery(search.value, search.selectionStart));
    const active = picked !== idle || String(query || "").trim();
    return h(
      "div",
      { class: "story-filter" },
      h("label", { for: selectId }, selectLabel),
      picker,
      search,
      shown === null ? "" : h("span", { class: "row-count" }, `Showing ${shown} of ${total}`),
      active ? h("button", { class: "btn link", onclick: onClear }, "Clear filter") : ""
    );
  }

  const SCENARIO_LABELS = { positive: "Positive", negative: "Negative", dimension: "Dimension", blindspot: "Blind spot" };
  const scenarioLabel = (type) => SCENARIO_LABELS[type] || type;

  // Test cases are shown under the requirement they name, in the same order as the Requirements tab.
  function testCaseGroups(rows) {
    const stories = [];
    const byId = new Map();
    filledRows("requirements").forEach((req) => {
      const id = req.req_id.trim();
      if (!id || byId.has(id)) return;
      const group = { id, req, items: [] };
      byId.set(id, group);
      stories.push(group);
    });
    const unknown = new Map();
    const unlinked = [];
    rows.forEach((row, index) => {
      const id = linkIds(row.linked_req)[0];
      const item = { row, index };
      if (!id) unlinked.push(item);
      else if (byId.has(id)) byId.get(id).items.push(item);
      else {
        if (!unknown.has(id)) unknown.set(id, { id, req: null, items: [] });
        unknown.get(id).items.push(item);
      }
    });
    return { stories, unknown: [...unknown.values()], unlinked };
  }

  const storyAnchor = (id) => `story-group-${String(id).replace(/[^A-Za-z0-9_-]/g, "_")}`;

  function caseGrid(spec, items) {
    return h(
      "table",
      { class: "grid", "aria-label": spec.label },
      h("thead", {}, h("tr", {}, ...spec.columns.map((c) => h("th", { style: `min-width:${c.width || 100}px` }, c.label, c.required ? h("span", { class: "req", title: "Required" }, " *") : "")), h("th", {}, ""))),
      h(
        "tbody",
        {},
        items.map(({ row, index }) =>
          h(
            "tr",
            {},
            ...spec.columns.map((c) => h("td", {}, cellControl("testCases", c, index, row[c.key]))),
            h("td", { class: "row-actions" }, h("button", { class: "btn icon-btn", title: "Delete row", "aria-label": `Delete row ${index + 1}`, onclick: () => deleteRow("testCases", index) }, "\u00d7"))
          )
        )
      )
    );
  }

  function storySection(spec, group) {
    const n = group.items.length;
    const counts = {};
    group.items.forEach(({ row }) => {
      const status = row.last_status || "Not Run";
      counts[status] = (counts[status] || 0) + 1;
    });
    return h(
      "section",
      { class: `story-group ${group.tone || ""}`, id: storyAnchor(group.anchor) },
      h(
        "div",
        { class: "story-head" },
        h("div", { class: "story-id" }, group.label),
        h("div", { class: "story-copy" }, group.meta ? h("div", { class: "story-meta" }, group.meta) : "", h("div", { class: "story-desc" }, group.note)),
        h(
          "div",
          { class: "story-stats" },
          h("span", { class: "row-count" }, `${n} ${n === 1 ? "test case" : "test cases"}`),
          ...Object.entries(counts).map(([status, count]) => h("span", { class: `pill status-${status.replace(/\s+/g, "")}` }, `${count} ${status}`))
        )
      ),
      n ? h("div", { class: "table-wrap" }, caseGrid(spec, group.items)) : h("div", { class: "story-empty" }, group.empty)
    );
  }

  function caseHaystack(row, req) {
    return [row.tc_id, row.title, row.pre_condition, row.steps, row.expected_result, row.module, row.priority, row.linked_req, row.last_status, req && req.req_id, req && req.module, req && req.description, req && req.priority, req && req.platform, req && req.acceptance_criteria];
  }

  // Dropdown plus keyword search shared by the Test Cases tab and the User Story tab.
  function caseBrowser(spec, rows, opts) {
    const { stories, unknown, unlinked } = testCaseGroups(rows);
    const query = state.view[opts.queryKey];
    const searching = String(query || "").trim().length > 0;
    const narrow = (items, req) => items.filter((item) => matchesQuery(query, caseHaystack(item.row, req)));
    const sectionFor = (g) => {
      const items = narrow(g.items, g.req);
      const meta = g.req ? [g.req.module, g.req.priority].map((v) => String(v || "").trim()).filter(Boolean).join(" · ") : "";
      return storySection(spec, {
        anchor: `${opts.selectId}-${g.id}`,
        label: g.id,
        meta,
        note: g.req ? clipText(g.req.description, 160) || "No description." : "This id is not in the Requirements tab.",
        empty: "No test case is linked to this story. Set Linked req on a test case to place it here.",
        tone: g.req ? (items.length ? "" : "empty") : "unknown",
        items,
      });
    };
    const options = [
      { value: "", label: "Select a story" },
      { value: "all", label: `All stories (${rows.length} test cases)` },
      ...stories.map((g) => ({ value: g.id, label: `${g.id} - ${String(g.req.module || "").trim() || "No module"} (${g.items.length})` })),
      ...unknown.map((g) => ({ value: g.id, label: `${g.id} - not in Requirements (${g.items.length})` })),
      ...(unlinked.length ? [{ value: "unlinked", label: `Not linked to a story (${unlinked.length})` }] : []),
    ];
    if (!options.some((o) => o.value === state.view[opts.pickedKey])) state.view[opts.pickedKey] = "";
    const picked = state.view[opts.pickedKey];
    const waiting = !picked && !searching;
    // A blank pick shows nothing. A search with no story chosen looks through every story.
    const pickedOk = (id) => !waiting && (!picked || picked === "all" || picked === id);
    const keepGroup = (g) => {
      const matched = narrow(g.items, g.req).length;
      if (searching) return matched > 0;
      // On the User Story tab, stories with no cases stay hidden until one story is chosen.
      if (opts.hideEmpty && picked === "all") return g.items.length > 0;
      return true;
    };
    const groups = [
      ...stories.filter((g) => pickedOk(g.id)).map((g) => ({ section: sectionFor(g), count: narrow(g.items, g.req).length, keep: keepGroup(g) })),
      ...unknown.filter((g) => pickedOk(g.id)).map((g) => ({ section: sectionFor(g), count: narrow(g.items, g.req).length, keep: keepGroup(g) })),
    ];
    const unlinkedShown = unlinked.length && pickedOk("unlinked") ? narrow(unlinked, null) : [];
    if (unlinkedShown.length || (unlinked.length && pickedOk("unlinked") && !searching)) {
      groups.push({
        count: unlinkedShown.length,
        keep: true,
        section: storySection(spec, {
          anchor: `${opts.selectId}-unlinked`,
          label: "Not linked to a story",
          meta: "",
          note: "These test cases do not name a requirement. Set Linked req to place one under a story.",
          empty: "",
          tone: "unlinked",
          items: unlinkedShown,
        }),
      });
    }
    const shown = waiting ? null : groups.reduce((n, g) => n + g.count, 0);
    const bar = filterBar({
      selectId: opts.selectId,
      selectLabel: opts.selectLabel,
      options,
      picked,
      searchId: opts.searchId,
      searchLabel: opts.searchLabel,
      query,
      shown,
      total: rows.length,
      idle: "",
      onPick: (value) => {
        state.view[opts.pickedKey] = value;
        rerender();
        if (opts.revealBoard) {
          const el = document.getElementById(opts.boardId);
          if (el) el.scrollIntoView({ block: "start" });
        }
      },
      onQuery: (value, caret) => {
        state.view[opts.queryKey] = value;
        rerender(opts.searchId, caret);
      },
      onClear: () => {
        state.view[opts.pickedKey] = "";
        state.view[opts.queryKey] = "";
        rerender();
      },
    });
    const visibleGroups = waiting ? [] : groups.filter((g) => g.keep);
    const prompt = searching
      ? `No test cases match “${clipText(query, 80)}”.`
      : waiting
        ? "Please select a story to continue."
        : picked === "all"
          ? "No test cases are linked to a story yet."
          : "No test cases for this story.";
    const board = h(
      "div",
      { id: opts.boardId },
      visibleGroups.length ? visibleGroups.map((g) => g.section) : h("div", { class: "filter-empty" }, prompt)
    );
    board.addEventListener("input", onCellEdit);
    board.addEventListener("change", (event) => {
      onCellEdit(event);
      const key = event.target && event.target.dataset && event.target.dataset.key;
      // Rebuild the groups once a case is moved, and refresh the pass/fail count on its story.
      if (key === "linked_req" || key === "last_status") {
        const dest = key === "linked_req" ? linkIds(event.target.value)[0] || "unlinked" : "";
        // When one story is open, follow the case to the story it was moved to so it does not seem to vanish.
        const oneStory = state.view[opts.pickedKey] && state.view[opts.pickedKey] !== "all";
        if (dest && oneStory) state.view[opts.pickedKey] = dest;
        const y = window.scrollY;
        render();
        if (dest && state.view[opts.pickedKey] === "all") {
          const el = document.getElementById(storyAnchor(`${opts.selectId}-${dest}`));
          if (el) el.scrollIntoView({ block: "start" });
          else window.scrollTo(0, y);
        } else window.scrollTo(0, y);
      }
    });
    return { filterBar: bar, board };
  }

  function renderTestCases(spec, rows) {
    return caseBrowser(spec, rows, {
      pickedKey: "story",
      queryKey: "caseQuery",
      selectId: "story-filter",
      searchId: "case-search",
      selectLabel: "Show test cases for",
      searchLabel: "Search story, title or steps",
      boardId: "case-board",
    });
  }

  function renderRequirements(spec, rows) {
    const seen = new Set();
    const options = [
      { value: "", label: "Select a story" },
      { value: "all", label: `All stories (${rows.filter((r) => String(r.req_id || "").trim()).length})` },
    ];
    rows.forEach((row) => {
      const id = String(row.req_id || "").trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      const module = String(row.module || "").trim();
      options.push({ value: id, label: module ? `${id} - ${module}` : id });
    });
    if (!options.some((o) => o.value === state.view.req)) state.view.req = "";
    const picked = state.view.req;
    const query = state.view.reqQuery;
    const searching = String(query || "").trim().length > 0;
    const waiting = !picked && !searching;
    const visible = waiting
      ? []
      : rows
          .map((row, index) => ({ row, index }))
          .filter(({ row }) => {
            const id = String(row.req_id || "").trim();
            if (picked && picked !== "all" && id !== picked) return false;
            return matchesQuery(query, [row.req_id, row.module, row.description, row.priority, row.platform, row.acceptance_criteria]);
          });
    const grid = h(
      "table",
      { class: "grid", "aria-label": spec.label },
      h("thead", {}, h("tr", {}, ...spec.columns.map((c) => h("th", { style: `min-width:${c.width || 100}px` }, c.label, c.required ? h("span", { class: "req", title: "Required" }, " *") : "")), h("th", {}, ""))),
      h(
        "tbody",
        {},
        visible.map(({ row, index }) =>
          h(
            "tr",
            {},
            ...spec.columns.map((c) => h("td", {}, cellControl("requirements", c, index, row[c.key]))),
            h("td", { class: "row-actions" }, h("button", { class: "btn icon-btn", title: "Delete row", "aria-label": `Delete row ${index + 1}`, onclick: () => deleteRow("requirements", index) }, "\u00d7"))
          )
        )
      )
    );
    grid.addEventListener("input", onCellEdit);
    grid.addEventListener("change", onCellEdit);
    const bar = filterBar({
      selectId: "req-filter",
      selectLabel: "Show user story",
      options,
      picked,
      searchId: "req-search",
      searchLabel: "Search id, module or description",
      query,
      shown: waiting || (!searching && !visible.length) ? null : visible.length,
      total: rows.length,
      idle: "",
      onPick: (value) => {
        state.view.req = value;
        rerender();
      },
      onQuery: (value, caret) => {
        state.view.reqQuery = value;
        rerender("req-search", caret);
      },
      onClear: () => {
        state.view.req = "";
        state.view.reqQuery = "";
        rerender();
      },
    });
    const prompt = searching ? `No user stories match “${clipText(query, 80)}”.` : "Please select a story to continue.";
    const board = visible.length ? h("div", { class: "table-wrap" }, grid) : h("div", { class: "filter-empty" }, prompt);
    return { filterBar: bar, board };
  }

  function renderDataPanel(table) {
    const spec = SCHEMA[table];
    const panel = $("panel-data");
    refreshDatalists();
    const rows = state.data[table];

    // User stories come from Word documents (several at once); the other tables still import CSV or Excel.
    const fromWord = table === "requirements";
    const fileInput = fromWord
      ? h("input", { type: "file", accept: ".docx,.doc,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document", multiple: true, hidden: true, id: "import-file" })
      : h("input", { type: "file", accept: ".csv,.xlsx,text/csv", hidden: true, id: "import-file" });
    fileInput.addEventListener("change", () => (fromWord ? importWord(fileInput) : importCsv(table, fileInput)));

    // Shown only when the user asks. It stays off after a story is picked or a search is typed.
    const issuesToggle = h(
      "button",
      {
        class: "btn link",
        id: "check-issues",
        type: "button",
        onclick: () => {
          state.view.showIssues = !state.view.showIssues;
          rerender();
        },
      },
      state.view.showIssues ? "Hide issues" : "Check for issues"
    );

    const grid = h(
      "table",
      { class: "grid", "aria-label": spec.label },
      h("thead", {}, h("tr", {}, ...spec.columns.map((c) => h("th", { style: `min-width:${c.width || 100}px` }, c.label, c.required ? h("span", { class: "req", title: "Required" }, " *") : "")), h("th", {}, ""))),
      h(
        "tbody",
        {},
        rows.map((row, i) =>
          h(
            "tr",
            {},
            ...spec.columns.map((c) => h("td", {}, cellControl(table, c, i, row[c.key]))),
            h("td", { class: "row-actions" }, h("button", { class: "btn icon-btn", title: "Delete row", "aria-label": `Delete row ${i + 1}`, onclick: () => deleteRow(table, i) }, "\u00d7"))
          )
        )
      )
    );
    grid.addEventListener("input", onCellEdit);
    grid.addEventListener("change", onCellEdit);
    const cases = table === "testCases" && rows.length ? renderTestCases(spec, rows) : null;
    const stories = table === "requirements" && rows.length ? renderRequirements(spec, rows) : null;
    const custom = cases || stories;
    if (custom) custom.filterBar.append(issuesToggle);

    panel.replaceChildren(
      h("h2", {}, spec.label),
      h("p", { class: "hint" }, spec.hint),
      h(
        "div",
        { class: "toolbar" },
        h("button", { class: "btn primary", onclick: () => addRow(table) }, "+ Add row"),
        h("button", { class: "btn", id: "import-button", title: fromWord ? "Choose one or more Word (.docx or .doc) files. Each file is saved as a user story." : "", onclick: () => fileInput.click() }, fromWord ? "Import Word" : "Import CSV / Excel"),
        h("button", { class: "btn", onclick: () => exportCsv(table) }, "Export CSV"),
        h("span", { class: "spacer" }),
        custom ? "" : issuesToggle,
        h("button", { class: "btn danger", onclick: () => clearTable(table) }, "Clear table"),
        fileInput
      ),
      // The picker sits above the optional issues list. The check control lives in the filter bar when there is one.
      custom ? custom.filterBar : "",
      h("div", { id: "issues-box" }),
      rows.length && !custom ? h("div", { class: "grid-meta" }, h("span", { class: "row-count" }, `${rows.length} ${rows.length === 1 ? "row" : "rows"}`), h("span", { class: "muted" }, "Changes save automatically in this browser.")) : "",
      rows.length ? (custom ? custom.board : h("div", { class: "table-wrap" }, grid)) : h("div", { class: "empty-state" }, fromWord ? "No user stories yet. Add a row, or use Import Word to upload your story documents (.docx or .doc)." : `No ${spec.label.toLowerCase()} yet. Add a row or import a CSV / Excel file.`)
    );
    updateValidationUI();
  }

  function onCellEdit(event) {
    const t = event.target;
    if (!t.dataset || !t.dataset.table) return;
    state.data[t.dataset.table][Number(t.dataset.row)][t.dataset.key] = t.value;
    if (t.tagName === "SELECT") t.dataset.value = t.value;
    saveDraft();
    refreshDatalists();
    updateValidationUI();
    renderTabs();
  }

  function updateValidationUI() {
    if (!DATA_TABLES.includes(state.tab)) return;
    const { errors, warnings, bad } = validate();
    document.querySelectorAll("#panel-data [data-table]").forEach((el) => {
      el.classList.toggle("invalid", bad.has(`${el.dataset.table}:${el.dataset.row}:${el.dataset.key}`));
    });
    const box = $("issues-box");
    if (!box) return;
    if (!state.view.showIssues) {
      box.replaceChildren();
      return;
    }
    const problems = errors[state.tab];
    const notes = warnings[state.tab];
    const hide = h("button", { class: "btn link", id: "hide-issues", type: "button", onclick: () => { state.view.showIssues = false; rerender(); } }, "Hide");
    if (!problems.length && !notes.length) {
      box.replaceChildren(h("div", { class: "issues" }, h("div", { class: "issues-head" }, h("span", {}, "No issues found."), hide)));
      return;
    }
    box.replaceChildren(
      h(
        "div",
        { class: "issues" },
        h("div", { class: "issues-head" }, h("strong", {}, problems.length ? "Fix before running:" : "Heads up:"), hide),
        problems.length ? h("ul", {}, problems.slice(0, 8).map((m) => h("li", {}, m))) : null,
        notes.length && problems.length ? h("strong", {}, "Heads up:") : null,
        notes.length ? h("ul", {}, notes.slice(0, 8).map((m) => h("li", {}, m))) : null
      )
    );
  }

  function addRow(table) {
    const row = newRow(table);
    // A brand new row would be hidden by a keyword, so clear the search and show the full list.
    if (table === "requirements") {
      state.view.reqQuery = "";
      // Show only the new story so the full list does not open.
      state.view.req = row.req_id;
    }
    if (table === "testCases") {
      state.view.caseQuery = "";
      // With one story open, a new test case belongs to that story. Otherwise show only the new row.
      if (state.view.story && !["all", "unlinked"].includes(state.view.story)) row.linked_req = state.view.story;
      else if (!state.view.story) state.view.story = "unlinked";
    }
    state.data[table].push(row);
    saveDraft();
    render();
    const rows = document.querySelectorAll("#panel-data tbody tr");
    const last = rows[rows.length - 1];
    if (last) {
      last.scrollIntoView({ block: "center" });
      const first = last.querySelector("input, textarea");
      if (first) first.focus();
    }
  }
  function deleteRow(table, index) {
    state.data[table].splice(index, 1);
    saveDraft();
    render();
  }
  function clearTable(table) {
    if (state.data[table].length && !confirm(`Remove all ${SCHEMA[table].label.toLowerCase()} rows?`)) return;
    state.data[table] = [];
    saveDraft();
    render();
  }
  function clearAll() {
    if (!confirm("Remove all entered data and the last result from this browser?")) return;
    DATA_TABLES.forEach((t) => (state.data[t] = []));
    state.result = null;
    state.out = null;
    state.runError = "";
    state.story.out = null;
    state.change.result = null;
    state.change.out = null;
    state.change.fields = { reqId: "", description: "", acceptanceCriteria: "" };
    state.feedback = emptyFeedback();
    state.bot.messages = [];
    saveDraft();
    saveWorkspace(); // clearing on purpose also empties the saved copy on this computer
    render();
  }

  // ---------- import / export ----------
  async function api(path, body) {
    const response = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    let payload = {};
    try {
      payload = await response.json();
    } catch (error) {
      // Non-JSON response; handled below.
    }
    if (response.status === 404 && path.startsWith("/api/")) {
      // Every route the page calls exists in this version, so a 404 means the server was started before it was updated.
      const error = new Error(`The QA Intelligence Agent server on this computer is out of date (it has no ${path}). Close its window, start it again with the desktop shortcut, then reload this page.`);
      error.outdated = true;
      throw error;
    }
    if (!response.ok) throw new Error(payload.error || `Request failed (${response.status}).`);
    return payload;
  }

  function toBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }

  async function importCsv(table, input) {
    const file = input.files && input.files[0];
    input.value = "";
    if (!file) return;
    const isWorkbook = /\.xlsx$/i.test(file.name);
    // Workbooks travel as base64 (about 4/3 larger) inside a 5 MB request limit.
    if (file.size > (isWorkbook ? 3.5 : 5) * 1024 * 1024) return alert(`That file is larger than ${isWorkbook ? "3.5" : "5"} MB.`);
    try {
      const body = isWorkbook ? { table, fileBase64: toBase64(await file.arrayBuffer()) } : { table, text: await file.text() };
      const { rows, sheet, executions } = await api("/api/import", body);
      const imported = normalizeRows(table, rows);
      if (!imported.length) return alert(`No rows were found in that ${isWorkbook ? "workbook" : "CSV"}.`);
      const replace = state.data[table].length > 0 && confirm(`Replace the ${state.data[table].length} existing rows?\n\nOK = replace, Cancel = append the ${imported.length} imported rows.`);
      state.data[table] = replace || !state.data[table].length ? imported : state.data[table].concat(imported);
      // Status columns per test cycle in the test case sheet become the execution history.
      const cycleRows = normalizeRows("executions", executions || []);
      if (cycleRows.length && confirm(`Found ${cycleRows.length} results in the cycle columns of this sheet. Use them as Execution Results${state.data.executions.length ? " (replaces the current ones)" : ""}?`)) {
        state.data.executions = cycleRows;
      }
      if (sheet) alert(`Imported ${imported.length} rows from sheet "${sheet}".`);
      saveDraft();
      render();
    } catch (error) {
      alert(`Import failed: ${error.message}`);
    }
  }

  function csvCell(value) {
    let text = String(value === undefined || value === null ? "" : value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`; // neutralise spreadsheet formula injection
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }
  function exportCsv(table) {
    const spec = SCHEMA[table];
    const lines = [spec.columns.map((c) => c.key).join(",")];
    filledRows(table).forEach((r) => lines.push(spec.columns.map((c) => csvCell(r[c.key])).join(",")));
    const url = URL.createObjectURL(new Blob([lines.join("\n") + "\n"], { type: "text/csv" }));
    const link = h("a", { href: url, download: `${table}.csv` });
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  // The built-in dummy stories and test cases (AI/data/sample) are no longer offered. An earlier version let people load
  // them, so drop any row that is identical to a sample row. Rows the user typed or imported are never touched.
  async function removeSampleRows() {
    let sample;
    try {
      sample = await api("/api/sample");
    } catch (error) {
      return 0;
    }
    const key = (a, b) => `${String(a || "").trim()}|${String(b || "").replace(/\s+/g, " ").trim()}`;
    const dummyStories = new Set((sample.requirements || []).map((r) => key(r.req_id, r.description)));
    const dummyCases = new Set((sample.testCases || []).map((r) => key(r.tc_id, r.title)));
    const before = state.data.requirements.length + state.data.testCases.length + state.data.executions.length;
    state.data.requirements = state.data.requirements.filter((r) => !dummyStories.has(key(r.req_id, r.description)));
    const removedCases = new Set(state.data.testCases.filter((r) => dummyCases.has(key(r.tc_id, r.title))).map((r) => r.tc_id.trim()));
    state.data.testCases = state.data.testCases.filter((r) => !dummyCases.has(key(r.tc_id, r.title)));
    const remaining = new Set(state.data.testCases.map((r) => r.tc_id.trim()));
    state.data.executions = state.data.executions.filter((r) => !removedCases.has(r.tc_id.trim()) || remaining.has(r.tc_id.trim()));
    return before - (state.data.requirements.length + state.data.testCases.length + state.data.executions.length);
  }

  // ---------- Word import: one document is one user story ----------
  const normText = (text) => String(text || "").toLowerCase().replace(/\s+/g, " ").trim();

  async function importWord(input) {
    const files = Array.from(input.files || []);
    input.value = "";
    if (!files.length) return;
    const added = [];
    const updated = [];
    const problems = [];
    let unchanged = 0;
    for (const file of files) {
      if (!/\.docx?$/i.test(file.name)) {
        problems.push(`${file.name}: only Word .docx or .doc files can be imported.`);
        continue;
      }
      if (file.size > 15 * 1024 * 1024) {
        problems.push(`${file.name}: larger than 15 MB.`);
        continue;
      }
      try {
        const { stories, skipped } = await api("/api/import-docx", { files: [{ name: file.name, fileBase64: toBase64(await file.arrayBuffer()) }] });
        skipped.forEach((s) => problems.push(`${s.file}: ${s.reason}`));
        stories.forEach((story) =>
          normalizeRows("requirements", story.rows).forEach((row) => {
            const id = row.req_id.trim().toLowerCase();
            // The same story uploaded again (same id, or same wording) updates the saved one instead of duplicating it.
            const same = state.data.requirements.find((r) => (id && r.req_id.trim().toLowerCase() === id) || normText(r.description) === normText(row.description));
            if (same) {
              if (normText(same.description) === normText(row.description) && normText(same.acceptance_criteria) === normText(row.acceptance_criteria)) {
                unchanged++;
                return;
              }
              same.description = row.description;
              same.acceptance_criteria = row.acceptance_criteria;
              if (row.module) same.module = row.module;
              if (!same.platform) same.platform = row.platform;
              updated.push(same.req_id);
              return;
            }
            if (!row.req_id.trim()) row.req_id = nextStoryReqId();
            state.data.requirements.push(row);
            added.push(row.req_id);
          })
        );
      } catch (error) {
        if (error.outdated) {
          // The same message would repeat for every file; say it once.
          alert(`Nothing was imported.\n\n${error.message}`);
          return;
        }
        problems.push(`${file.name}: ${error.message}`);
      }
    }
    if (added.length || updated.length) {
      saveDraft();
      render();
      saveNow();
    }
    const lines = [`Word import: ${added.length} new ${added.length === 1 ? "story" : "stories"} saved${updated.length ? `, ${updated.length} updated` : ""}${unchanged ? `, ${unchanged} already saved` : ""}.`];
    if (added.length) lines.push(`New: ${added.join(", ")}`);
    if (problems.length) lines.push("", "Could not import:", ...problems);
    if (added.length || updated.length) lines.push("", "Next: open the User Story tab and generate test cases for them.");
    alert(lines.join("\n"));
  }

  // ---------- run + results ----------
  async function runAgent() {
    if (state.running) return;
    const { errors } = validate();
    const firstBad = DATA_TABLES.find((t) => errors[t].length);
    if (firstBad) {
      state.tab = firstBad;
      render();
      alert("Please fix the highlighted problems first.");
      return;
    }
    state.running = true;
    state.runError = "";
    state.result = null;
    state.defectEdits = {};
    state.view.results = "overview";
    state.tab = "results";
    render();
    try {
      state.result = await api("/api/run", {
        requirements: filledRows("requirements"),
        testCases: filledRows("testCases"),
        executions: filledRows("executions"),
        rejectedTitles: state.feedback.rejectedTitles,
      });
      state.feedback.shown += state.result.suggestions.filter((s) => s.type === "New").length;
      state.out = {
        edited: {},
        rejected: new Set(),
        editing: new Set(),
        suggestions: state.result.suggestions,
        picked: new Set(state.result.suggestions.filter((s) => s.type === "Update" || (s.type === "New" && !s.needsClarification)).map((s) => s.id)),
        added: new Set(),
        ids: {},
        notice: "",
      };
    } catch (error) {
      state.runError = error.message;
    }
    state.running = false;
    render();
  }

  // tone picks the accent colour of the card: brand, good, warn, bad or violet.
  function card(value, label, tone = "brand") {
    return h("div", { class: `card tone-${tone}` }, h("div", { class: "value" }, value), h("div", { class: "label" }, label));
  }

  // ---------- drafted test cases (shared by the Results tab and the User Story tab) ----------
  // A "source" holds one list of drafts: { suggestions, picked, added, ids, notice, root, onAdd }.
  // picked = ticked draft ids, added = drafts already copied to the Test Cases tab, ids = draft id -> test case id.

  // ---------- review feedback ----------
  // Every draft can be accepted as written, edited, or rejected. Accepted and edited drafts join the Test Cases tab (so the
  // next run learns their wording); rejected titles are sent with the next run so the same draft is not offered again.
  const MAX_REJECTED_TITLES = 500;
  const DRAFT_FIELDS = ["title", "preCondition", "steps", "expectedResult"];

  function emptyFeedback() {
    return { shown: 0, accepted: 0, edited: 0, rejected: 0, rejectedTitles: [] };
  }

  // The fields a draft shows and exports: the original text, overridden by whatever the user edited.
  const view = (src, s) => ({ ...s, ...(src.edited[s.id] || {}) });

  function rejectDraft(src, s) {
    src.rejected.add(s.id);
    src.picked.delete(s.id);
    src.editing.delete(s.id);
    state.feedback.rejected++;
    state.feedback.rejectedTitles.push(s.title);
    if (state.feedback.rejectedTitles.length > MAX_REJECTED_TITLES) state.feedback.rejectedTitles.shift();
  }

  function undoRejections(src) {
    src.suggestions
      .filter((s) => src.rejected.has(s.id))
      .forEach((s) => {
        state.feedback.rejected = Math.max(0, state.feedback.rejected - 1);
        const at = state.feedback.rejectedTitles.lastIndexOf(s.title);
        if (at >= 0) state.feedback.rejectedTitles.splice(at, 1);
      });
    src.rejected.clear();
  }

  // Closing the editor on text identical to the original means "not edited".
  function finishEdit(src, s) {
    const e = src.edited[s.id];
    if (e && DRAFT_FIELDS.every((k) => e[k] === undefined || e[k] === s[k])) delete src.edited[s.id];
    src.editing.delete(s.id);
  }

  function feedbackNote() {
    const f = state.feedback;
    const decided = f.accepted + f.edited + f.rejected;
    if (!decided) return "";
    return h(
      "div",
      { class: "feedback", role: "status" },
      h("strong", {}, "Review feedback: "),
      `${f.accepted} accepted as written, ${f.edited} edited, ${f.rejected} rejected (acceptance rate ${pct(f.accepted + f.edited, decided)}%). `,
      h("span", { class: "muted" }, "Edited drafts teach the agent your wording; rejected ones are not offered again. "),
      h("button", { class: "btn link", onclick: () => {
        state.feedback = emptyFeedback();
        saveDraft();
        render();
      } }, "Reset")
    );
  }

  // Next free test case ids, keeping the style already in use ("TC1", "TC-007", "TC_12").
  function nextTcIds(count) {
    let best = { n: 0, prefix: "TC-", width: 3 };
    state.data.testCases.forEach((r) => {
      const m = String(r.tc_id).trim().match(/^(.*?)(\d+)$/);
      if (m && Number(m[2]) >= best.n) best = { n: Number(m[2]), prefix: m[1], width: m[2].startsWith("0") ? m[2].length : 0 };
    });
    return Array.from({ length: count }, (_, i) => `${best.prefix}${String(best.n + 1 + i).padStart(best.width, "0")}`);
  }

  // Add drafted test cases (type "New") to the Test Cases tab. They start as "Not Run" so they show up as work to do.
  function addDrafts(src, onlyIds) {
    const allow = onlyIds ? new Set(onlyIds) : null;
    const picked = src.suggestions.filter((s) => s.type === "New" && src.picked.has(s.id) && !src.added.has(s.id) && !src.rejected.has(s.id) && (!allow || allow.has(s.id)));
    // A case with the same title under the same story is already saved, so saving twice never duplicates it.
    const caseKey = (req, title) => `${String(req || "").trim().toLowerCase()}|${String(title || "").replace(/\s+/g, " ").trim().toLowerCase()}`;
    const existing = new Map(state.data.testCases.map((r) => [caseKey(r.linked_req, r.title), r.tc_id]));
    const drafts = [];
    src.skipped = 0;
    picked.forEach((s) => {
      const same = existing.get(caseKey(s.linkedReq, view(src, s).title));
      if (!same) return drafts.push(s);
      src.added.add(s.id);
      src.ids[s.id] = same;
      src.editing.delete(s.id);
      src.skipped++;
    });
    const ids = nextTcIds(drafts.length);
    drafts.forEach((s, i) => {
      const v = view(src, s);
      state.data.testCases.push({
        tc_id: ids[i],
        title: v.title,
        pre_condition: v.preCondition || "",
        steps: v.steps,
        expected_result: v.expectedResult,
        module: s.module,
        priority: PRIORITIES.includes(s.priority) ? s.priority : "P3",
        linked_req: s.linkedReq,
        last_status: "Not Run",
      });
      src.added.add(s.id);
      src.ids[s.id] = ids[i];
      src.editing.delete(s.id);
      if (src.edited[s.id]) state.feedback.edited++;
      else state.feedback.accepted++;
    });
    if (drafts.length && src.onAdd) src.onAdd();
    return drafts.length;
  }

  // Replace a vague expected result with the improved wording.
  function applyUpdates(src) {
    let count = 0;
    src.suggestions
      .filter((s) => s.type === "Update" && src.picked.has(s.id) && !src.added.has(s.id))
      .forEach((s) => {
        const row = state.data.testCases.find((r) => r.tc_id.trim() === s.tcId);
        if (!row) return;
        row.expected_result = s.expectedResult;
        src.added.add(s.id);
        count++;
      });
    return count;
  }

  function redraw(src, notice) {
    const y = window.scrollY;
    src.notice = notice || "";
    saveDraft();
    render();
    window.scrollTo(0, y);
  }

  // The column layout the team asked for when sharing drafted test cases.
  const EXCEL_COLUMNS = ["S.No", "Requirement ID", "Section", "Priority", "Platform", "Title", "Pre condition", "Steps", "Expected Result"];

  async function downloadExcel(fileName, columns, rows, sheetName) {
    try {
      const response = await fetch("/api/export", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ columns, rows, fileName, sheetName }) });
      if (!response.ok) {
        let message = `Export failed (${response.status}).`;
        try {
          message = (await response.json()).error || message;
        } catch (error) {
          // Keep the generic message.
        }
        throw new Error(message);
      }
      const url = URL.createObjectURL(await response.blob());
      const link = h("a", { href: url, download: fileName });
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      alert(error.message);
    }
  }

  function exportDrafts(src, fileName, onlyIds) {
    const allow = onlyIds ? new Set(onlyIds) : null;
    const chosen = src.suggestions.filter((s) => s.type === "New" && src.picked.has(s.id) && !src.rejected.has(s.id) && (!allow || allow.has(s.id)));
    if (!chosen.length) return alert("Tick at least one test case to download.");
    const rows = chosen.map((s, i) => {
      const v = view(src, s);
      return [i + 1, s.linkedReq || s.reqId, s.area || s.module, s.priority, s.platform || "All", v.title, v.preCondition || "", v.steps, v.expectedResult];
    });
    downloadExcel(fileName, EXCEL_COLUMNS, rows, "Test Cases");
  }

  function tickBox(src, id, disabled) {
    const box = h("input", { type: "checkbox", "aria-label": `Select ${id}`, disabled: disabled || false });
    box.checked = src.picked.has(id);
    box.addEventListener("change", () => {
      if (box.checked) src.picked.add(id);
      else src.picked.delete(id);
      updatePickedCounts(src);
    });
    return box;
  }

  function updatePickedCounts(src) {
    if (!src.root) return;
    src.root.querySelectorAll("[data-pick-count]").forEach((el) => {
      const type = el.dataset.pickCount;
      const allow = el.dataset.pickIds ? new Set(el.dataset.pickIds.split(",").filter(Boolean)) : null;
      const n = src.suggestions.filter((s) => s.type === type && src.picked.has(s.id) && !src.added.has(s.id) && (!allow || allow.has(s.id))).length;
      el.textContent = String(n);
      el.closest("button").disabled = n === 0;
    });
  }

  function draftHaystack(src, s) {
    const v = view(src, s);
    return [v.title, v.preCondition, v.steps, v.expectedResult, s.module, s.platform, s.scenarioType, scenarioLabel(s.scenarioType), s.priority, s.reqId, s.area, s.rationale];
  }

  function draftsSection(src, drafts, { id, heading, hint, fileName, query, type }) {
    if (!drafts.length) return "";
    const notRejected = drafts.filter((s) => !src.rejected.has(s.id));
    const visible = notRejected.filter((s) => {
      if (type && type !== "all" && s.scenarioType !== type) return false;
      return matchesQuery(query, draftHaystack(src, s));
    });
    const hiddenSearch = notRejected.length - visible.length;
    const selectable = visible.filter((s) => !src.added.has(s.id));
    const toolbar = h(
      "div",
      { class: "toolbar" },
      h("button", { class: "btn primary", onclick: () => {
        const n = addDrafts(src, hiddenSearch ? selectable.map((s) => s.id) : null);
        redraw(src, `${n} test case(s) saved to the Test Cases tab under their stories${src.skipped ? ` (${src.skipped} already saved, not repeated)` : ""}. They are kept in this browser and on this computer. Run the agent again to refresh coverage.`);
        saveNow();
      } }, "Save selected to Test Cases (", h("span", { "data-pick-count": "New", "data-pick-ids": hiddenSearch ? selectable.map((s) => s.id).join(",") : false }, "0"), ")"),
      h("button", { class: "btn", onclick: () => {
        selectable.forEach((s) => src.picked.add(s.id));
        redraw(src, src.notice);
      } }, "Select all"),
      h("button", { class: "btn", onclick: () => {
        selectable.forEach((s) => src.picked.delete(s.id));
        redraw(src, src.notice);
      } }, "Clear selection"),
      h("span", { class: "spacer" }),
      h("button", { class: "btn", onclick: () => exportDrafts(src, fileName, hiddenSearch ? selectable.map((s) => s.id) : null) }, "Download selected as Excel")
    );
    const rows = visible.map((s) => {
      const done = src.added.has(s.id);
      const editing = src.editing.has(s.id) && !done;
      const v = view(src, s);
      // While editing, each field becomes a box; typing is kept in src.edited and used by Add and Excel download.
      const box = (key, tag) => {
        const el = tag === "input" ? h("input", { type: "text", "aria-label": `${key} of ${s.id}` }) : h("textarea", { rows: key === "preCondition" ? "2" : "7", "aria-label": `${key} of ${s.id}` });
        el.value = v[key] || "";
        el.addEventListener("input", () => {
          src.edited[s.id] = { ...(src.edited[s.id] || {}), [key]: el.value };
        });
        return el;
      };
      return h(
        "tr",
        { class: done ? "done" : "" },
        h("td", {}, tickBox(src, s.id, done)),
        h("td", {}, h("div", {}, s.reqId), s.area ? h("div", { class: "muted" }, s.area) : "", s.scenarioType ? h("div", { class: "muted" }, scenarioLabel(s.scenarioType)) : "", s.platform ? h("div", { class: "muted" }, `Platform: ${s.platform}`) : ""),
        editing
          ? h("td", {}, box("title", "input"), h("div", { class: "muted" }, "Pre condition"), box("preCondition", "textarea"))
          : h(
              "td",
              {},
              h("div", { class: "strong" }, v.title),
              v.preCondition ? h("div", { class: "muted" }, `Pre condition: ${v.preCondition}`) : "",
              s.needsClarification ? h("div", { class: "muted" }, "Needs clarification with the product owner") : ""
            ),
        editing ? h("td", {}, box("steps", "textarea")) : h("td", { class: "pre" }, v.steps),
        editing ? h("td", {}, box("expectedResult", "textarea")) : h("td", { class: "pre" }, v.expectedResult),
        h("td", {}, done ? `Added as ${src.ids[s.id]}` : `${s.priority}${src.edited[s.id] ? " (edited)" : ""}`),
        h(
          "td",
          {},
          done
            ? ""
            : h(
                "div",
                { class: "row-actions" },
                h("button", { class: "btn link", onclick: () => {
                  if (editing) finishEdit(src, s);
                  else src.editing.add(s.id);
                  redraw(src, src.notice);
                } }, editing ? "Done" : "Edit"),
                h("button", { class: "btn link", onclick: () => {
                  rejectDraft(src, s);
                  redraw(src, src.notice);
                } }, "Reject")
              )
        )
      );
    });
    const hidden = drafts.length - notRejected.length;
    return h(
      "div",
      { id: `section-${id}`, class: "section sec-new" },
      h("h3", {}, heading),
      h("p", { class: "hint" }, hint),
      feedbackNote(),
      toolbar,
      h("div", { class: "table-wrap" }, h("table", { class: "result" }, h("thead", {}, h("tr", {}, ...["", "Requirement / area", "Title", "Steps", "Expected result", "Priority", "Review"].map((t) => h("th", {}, t)))), h("tbody", {}, rows))),
      hidden
        ? h("p", { class: "muted" }, `${hidden} rejected draft(s) hidden. `, h("button", { class: "btn link", onclick: () => {
            undoRejections(src);
            redraw(src, src.notice);
          } }, "Undo"))
        : "",
      hiddenSearch ? h("p", { class: "muted" }, `${hiddenSearch} draft(s) hidden by the filter.`) : ""
    );
  }

  function weakSection(src, items, opts = {}) {
    if (!items.length) return "";
    const fixable = items.filter((s) => s.type === "Update");
    const rows = items.map((s) => {
      const done = src.added.has(s.id);
      return h(
        "tr",
        { class: done ? "done" : "" },
        h("td", {}, s.type === "Update" ? tickBox(src, s.id, done) : ""),
        h("td", {}, h("div", { class: "strong" }, s.tcId), h("div", { class: "muted" }, s.title)),
        h("td", { class: "pre" }, s.currentExpected || "(empty)"),
        h("td", { class: "pre" }, s.type === "Update" ? s.expectedResult : `Needs your review: ${s.rationale}`),
        h("td", {}, done ? "Applied" : s.type === "Update" ? "Ready" : "Review")
      );
    });
    return h(
      "div",
      { id: `section-${opts.id || "fixWeak"}`, class: "section sec-fix" },
      h("h3", {}, opts.heading || `Weak expected results (${items.length})`),
      h("p", { class: "hint" }, opts.hint || "Existing expected results that cannot be verified. Ready ones carry improved wording; the rest need your decision."),
      fixable.length
        ? h("div", { class: "toolbar" }, h("button", { class: "btn primary", onclick: () => {
            const n = applyUpdates(src);
            redraw(src, `${n} expected result(s) updated in the Test Cases tab.`);
          } }, "Apply selected updates (", h("span", { "data-pick-count": "Update" }, "0"), ")"))
        : "",
      h("div", { class: "table-wrap" }, h("table", { class: "result" }, h("thead", {}, h("tr", {}, ...["", "Test case", "Current expected result", "Proposed", "Status"].map((t) => h("th", {}, t)))), h("tbody", {}, rows)))
    );
  }

  // ---------- test case quality findings ----------
  const QUALITY_COLUMNS = ["TC_ID", "Title", "Finding", "Details", "Suggested action"];

  function qualitySection(items) {
    if (!items.length) return "";
    const rows = items.map((q) =>
      h(
        "tr",
        {},
        h("td", {}, h("div", { class: "strong" }, q.tcId), h("div", { class: "muted" }, q.module)),
        h("td", { class: "pre" }, q.title),
        h("td", {}, h("div", { class: "strong" }, q.label), h("div", { class: "muted" }, q.detail)),
        h("td", {}, q.action)
      )
    );
    return h(
      "div",
      { id: "section-quality", class: "section sec-quality" },
      h("h3", {}, `Test case quality findings (${items.length})`),
      h("p", { class: "hint" }, "Test cases that copy another case's steps, or whose title does not match what they check."),
      h("div", { class: "toolbar" }, h("span", { class: "spacer" }), h("button", { class: "btn", onclick: () => downloadExcel("test_case_quality_findings.xlsx", QUALITY_COLUMNS, items.map((q) => [q.tcId, q.title, q.label, q.detail, q.action]), "Findings") }, "Download findings as Excel")),
      h("div", { class: "table-wrap" }, h("table", { class: "result" }, h("thead", {}, h("tr", {}, ...["Test case", "Title", "Finding", "Suggested action"].map((t) => h("th", {}, t)))), h("tbody", {}, rows)))
    );
  }

  // ---------- failed test cases -> defect drafts ----------
  const DEFECT_COLUMNS = ["S.No", "Defect Summary", "Requirement ID", "Module", "Severity", "Priority", "Test Case ID", "Failed In", "Pre condition", "Steps to Reproduce", "Expected Result", "Actual Result", "Existing Defect ID", "Notes"];
  const SEVERITIES = ["Critical", "High", "Medium", "Low"];

  const defectEdit = (d) => (state.defectEdits[d.id] = state.defectEdits[d.id] || { severity: d.severity, actualResult: "" });

  function defectsSection(items) {
    if (!items.length) return "";
    const rows = items.map((d) => {
      const edit = defectEdit(d);
      const severity = h("select", { "aria-label": `Severity of ${d.id}` }, SEVERITIES.map((o) => h("option", { value: o }, o)));
      severity.value = edit.severity;
      severity.addEventListener("change", () => (edit.severity = severity.value));
      const actual = h("textarea", { rows: "4", placeholder: d.actualResult, "aria-label": `Actual result of ${d.id}` });
      actual.value = edit.actualResult;
      actual.addEventListener("input", () => (edit.actualResult = actual.value));
      return h(
        "tr",
        {},
        h("td", {}, h("div", { class: "strong" }, d.tcId), h("div", { class: "muted" }, `Failed in: ${d.failedIn}`)),
        h("td", {}, h("div", { class: "strong" }, d.summary), h("div", { class: "muted" }, [d.requirement, d.module].filter(Boolean).join(" / ")), d.notes ? h("div", { class: "muted" }, d.notes) : ""),
        h("td", {}, severity),
        h("td", { class: "pre" }, d.steps),
        h("td", { class: "pre" }, d.expectedResult),
        h("td", {}, actual)
      );
    });
    const exportRows = () => items.map((d, i) => {
      const edit = defectEdit(d);
      return [i + 1, d.summary, d.requirement, d.module, edit.severity, d.priority, d.tcId, d.failedIn, d.preCondition, d.steps, d.expectedResult, edit.actualResult.trim() || d.actualResult, d.existingDefect, d.notes];
    });
    return h(
      "div",
      { id: "section-defects", class: "section sec-defect" },
      h("h3", {}, `Defect drafts for failed test cases (${items.length})`),
      h("p", { class: "hint" }, "One draft per failed test case. Add what you observed, adjust the severity, then download."),
      h("div", { class: "toolbar" }, h("span", { class: "spacer" }), h("button", { class: "btn", onclick: () => downloadExcel("defect_drafts.xlsx", DEFECT_COLUMNS, exportRows(), "Defects") }, "Download defect drafts as Excel")),
      h("div", { class: "table-wrap" }, h("table", { class: "result" }, h("thead", {}, h("tr", {}, ...["Test case", "Defect summary", "Severity", "Steps to reproduce", "Expected result", "Actual result"].map((t) => h("th", {}, t)))), h("tbody", {}, rows)))
    );
  }

  // ---------- requirements traceability matrix (RTM) ----------
  // One row per acceptance criterion: which test cases check it, how they last ran, and any defects.
  const RTM_COLUMNS = ["S.No", "Requirement ID", "Section", "Module", "Priority", "Acceptance criterion", "Coverage", "Test case IDs", "Latest status", "Defect IDs", "Risk"];
  const RTM_FILTERS = [["all", "All"], ["Covered", "Covered"], ["Partial", "Partly covered"], ["Uncovered", "Not covered"], ["failing", "With a failing test"]];

  // The status of a criterion is the worst latest status among its test cases.
  function rtmStatus(row) {
    const statuses = row.tests.map((t) => t.status);
    if (!statuses.length) return "No test";
    return ["Fail", "Blocked", "Not Run"].find((s) => statuses.includes(s)) || "Pass";
  }
  const statusPill = (status) => h("span", { class: `pill status-${String(status).replace(/\s+/g, "")}` }, status);
  const coveragePill = (coverage) => h("span", { class: `pill cov-${coverage}` }, coverage === "Partial" ? "Partly covered" : coverage === "Uncovered" ? "Not covered" : coverage);

  function traceabilitySection(t) {
    if (!t || !t.rows.length) return "";
    const s = t.summary;
    const filter = state.view.rtm;
    const rows = t.rows.filter((r) => (filter === "all" ? true : filter === "failing" ? rtmStatus(r) === "Fail" : r.coverage === filter));
    const exportRows = () => t.rows.map((r, i) => [i + 1, r.requirementId, r.area, r.module, r.priority, r.criterion, r.coverage, r.tests.map((x) => x.tcId).join(", "), rtmStatus(r), r.defects.join(", "), r.riskBand ? `${r.riskScore} ${r.riskBand}` : ""]);

    const picker = h("select", { id: "rtm-filter", "aria-label": "Show criteria" }, RTM_FILTERS.map(([value, label]) => h("option", { value }, label)));
    picker.value = filter;
    picker.addEventListener("change", () => {
      state.view.rtm = picker.value;
      render();
    });

    const rollup = t.requirements.map((q) =>
      h(
        "tr",
        {},
        h("td", {}, h("div", { class: "strong" }, q.requirementId), h("div", { class: "muted" }, q.module)),
        h("td", {}, q.priority),
        h("td", {}, `${q.covered} / ${q.criteria}`, q.partial ? h("div", { class: "muted" }, `${q.partial} partly`) : ""),
        h("td", {}, h("div", { class: "meter" }, h("span", { style: `width:${q.coveragePct}%` })), h("div", { class: "muted" }, `${q.coveragePct}%`)),
        h("td", {}, q.tests),
        h("td", {}, q.failing ? h("span", { class: "pill status-Fail" }, `${q.failing} failing`) : "-"),
        h("td", {}, q.defects.length ? q.defects.join(", ") : "-"),
        h("td", { class: `band-${q.riskBand}` }, q.riskBand ? `${q.riskScore} ${q.riskBand}` : "-")
      )
    );
    const detail = rows.map((r) =>
      h(
        "tr",
        {},
        h("td", {}, h("div", { class: "strong" }, r.requirementId), h("div", { class: "muted" }, r.area)),
        h("td", { class: "pre" }, r.criterion),
        h("td", {}, coveragePill(r.coverage)),
        h(
          "td",
          {},
          r.tests.length ? r.tests.map((x) => h("div", { class: "tc-line", title: x.title }, h("span", { class: "strong" }, x.tcId), " ", statusPill(x.status))) : h("span", { class: "muted" }, "None"),
          r.possible.length ? h("div", { class: "muted" }, `Possible only: ${r.possible.map((x) => x.tcId).join(", ")}`) : ""
        ),
        h("td", {}, r.defects.length ? r.defects.join(", ") : "-")
      )
    );
    const table = (head, body) => h("div", { class: "table-wrap" }, h("table", { class: "result" }, h("thead", {}, h("tr", {}, head.map((c) => h("th", {}, c)))), h("tbody", {}, body)));

    return h(
      "div",
      { id: "section-traceability", class: "section sec-trace" },
      h("h3", {}, "Requirements traceability matrix"),
      h("p", { class: "hint" }, "Every acceptance criterion, the test cases that check it and how they last ran. Built from your Requirements, Test Cases and Execution Results."),
      h(
        "div",
        { class: "cards compact" },
        card(`${s.coveragePct}%`, `Criteria fully covered (${s.covered} of ${s.criteria})`, "brand"),
        card(String(s.uncovered + s.partial), "Criteria with a gap", s.uncovered + s.partial ? "warn" : "good"),
        card(String(s.failingTests), "Failing test cases", s.failingTests ? "bad" : "good"),
        card(String(s.orphanTests), "Tests not linked to a criterion", s.orphanTests ? "violet" : "good")
      ),
      h("h4", {}, "By requirement"),
      table(["Requirement", "Priority", "Criteria covered", "Coverage", "Tests", "Failing", "Defects", "Risk"], rollup),
      h(
        "div",
        { class: "toolbar" },
        h("h4", { class: "inline" }, `By acceptance criterion (${rows.length})`),
        h("span", { class: "spacer" }),
        h("label", { class: "muted", for: "rtm-filter" }, "Show "),
        picker,
        h("button", { class: "btn", onclick: () => downloadExcel("requirements_traceability_matrix.xlsx", RTM_COLUMNS, exportRows(), "RTM") }, "Download RTM as Excel")
      ),
      rows.length ? table(["Requirement", "Acceptance criterion", "Coverage", "Test cases and latest status", "Defects"], detail) : h("p", { class: "hint" }, "No criteria match this filter."),
      t.orphans.length
        ? h(
            "details",
            { class: "more-files orphans" },
            h("summary", {}, `Test cases not linked to any criterion (${t.orphans.length})`),
            table(["Test case", "Title", "Latest status", "Possibly checks"], t.orphans.map((o) => h("tr", {}, h("td", {}, h("div", { class: "strong" }, o.tcId), h("div", { class: "muted" }, o.module)), h("td", { class: "pre" }, o.title), h("td", {}, statusPill(o.status)), h("td", {}, o.possible.length ? o.possible.join(", ") : "-"))))
          )
        : ""
    );
  }

  // Sub-tabs show one list at a time so the long result lists stay short.
  // items: [{ id, label, count, content }]; tabs with no content are left out.
  function subTabs(key, items) {
    const shown = items.filter((i) => i.content);
    if (!shown.length) return "";
    if (!shown.some((i) => i.id === state.view[key])) state.view[key] = shown[0].id;
    const active = shown.find((i) => i.id === state.view[key]);
    return h(
      "div",
      { class: "subtabs-wrap" },
      h(
        "div",
        { class: "subtabs", role: "tablist" },
        shown.map((i) =>
          h(
            "button",
            {
              class: "subtab",
              role: "tab",
              id: `subtab-${key}-${i.id}`,
              "aria-selected": String(i.id === active.id),
              onclick: () => {
                state.view[key] = i.id;
                render();
              },
            },
            i.label,
            i.count === undefined ? null : h("span", { class: "badge" }, i.count)
          )
        )
      ),
      active.content
    );
  }

  function scrollToSection(action) {
    state.view.results = action;
    render();
    const el = $(`section-${action}`);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function renderResults() {
    const panel = $("panel-results");
    if (state.running) {
      panel.replaceChildren(h("p", {}, h("span", { class: "spinner" }), "The agents are working on your data..."));
      return;
    }
    if (state.runError) {
      panel.replaceChildren(h("h2", {}, "Results"), h("div", { class: "error-box", role: "alert" }, state.runError));
      return;
    }
    const r = state.result;
    if (!r) {
      panel.replaceChildren(h("h2", {}, "Results"), h("div", { class: "empty-state" }, "No run yet. Import or enter your requirements and test cases, then press Run QA Agent."));
      return;
    }
    const m = r.metrics;
    const highRisk = (m.riskBands.Critical || 0) + (m.riskBands.High || 0);
    const drafts = r.suggestions.filter((s) => s.type === "New");
    const weak = r.suggestions.filter((s) => s.type === "Update" || s.type === "Review");

    const actionItems = r.recommendations.map((a, i) =>
      h(
        "li",
        { class: `reco reco-${a.action || "info"}` },
        h("span", { class: "reco-no" }, String(i + 1)),
        h("span", { class: "reco-text" }, a.text),
        a.action === "generate" && drafts.length ? h("button", { class: "btn link", onclick: () => scrollToSection("generate") }, "Show the drafted test cases") : "",
        a.action === "fixWeak" && weak.length ? h("button", { class: "btn link", onclick: () => scrollToSection("fixWeak") }, "Show the fixes") : "",
        a.action === "quality" && (r.quality || []).length ? h("button", { class: "btn link", onclick: () => scrollToSection("quality") }, "Show the findings") : "",
        a.action === "defects" && (r.defects || []).length ? h("button", { class: "btn link", onclick: () => scrollToSection("defects") }, "Show the defect drafts") : ""
      )
    );
    const otherFiles = r.files.filter((f) => f.name !== "QA_Report.html");

    panel.replaceChildren(
      h(
        "div",
        { class: "results-head" },
        h("h2", {}, "Results"),
        h("span", { class: "spacer" }),
        h("a", { class: "report-link", href: r.reportUrl, target: "_blank", rel: "noopener" }, "Open short report"),
        otherFiles.length
          ? h("details", { class: "more-files" }, h("summary", {}, `More files (${otherFiles.length})`), h("div", { class: "downloads" }, otherFiles.map((f) => h("a", { href: f.url, download: f.name }, f.name))))
          : ""
      ),
      h(
        "div",
        { class: "cards" },
        card(`${m.criteriaCoveragePct}%`, `Criteria covered (${m.criteriaCovered} of ${m.criteria})`, "brand"),
        card(`${m.execution.pass} / ${m.execution.fail} / ${m.execution.notRun}`, "Pass / Fail / Not run", "good"),
        card(String(highRisk), "High or Critical risk areas", highRisk ? "bad" : "good"),
        card(String(drafts.length), "Missing test cases drafted", "violet")
      ),
      state.out.notice ? h("div", { class: "notice", role: "status" }, state.out.notice) : "",
      subTabs("results", [
        {
          id: "overview",
          label: "Overview",
          content: h(
            "div",
            {},
            h(
              "div",
              { class: "section sec-reco", id: "section-recommended" },
              h("h3", {}, "Recommended actions"),
              actionItems.length ? h("ul", { class: "actions" }, actionItems) : h("p", { class: "hint" }, "No blocking issues found.")
            ),
            h(
              "div",
              { class: "section sec-risk", id: "section-risks" },
              h("h3", {}, "Top risks"),
              h(
                "table",
                { class: "result" },
                h("thead", {}, h("tr", {}, ...["Requirement / area", "Score", "Band", "Why"].map((c) => h("th", {}, c)))),
                h("tbody", {}, r.risks.slice(0, 5).map((x) => h("tr", {}, h("td", {}, x.reqId, x.area ? h("div", { class: "muted" }, x.area) : ""), h("td", {}, x.score), h("td", { class: `band-${x.band}` }, x.band), h("td", {}, h("ul", { class: "plain" }, x.evidence.slice(0, 2).map((e) => h("li", {}, e)))))))
              )
            ),
            r.criticIssues.length ? h("div", { class: "section sec-checks" }, h("h3", {}, "Checks that failed"), h("ul", { class: "plain" }, r.criticIssues.map((i) => h("li", {}, `${i.check}: ${i.detail}`)))) : ""
          ),
        },
        {
          id: "generate",
          label: "Missing test cases",
          count: drafts.length,
          content: draftsSection(state.out, drafts, {
            id: "generate",
            heading: `Missing test cases (${drafts.length} drafted)`,
            hint: "For criteria that no existing test case covers, highest risk first. Tick the ones you want, then add them to your Test Cases tab or download as Excel.",
            fileName: "new_test_cases.xlsx",
          }),
        },
        { id: "traceability", label: "Traceability", count: r.traceability ? r.traceability.rows.length : undefined, content: traceabilitySection(r.traceability) },
        { id: "fixWeak", label: "Weak results", count: weak.length, content: weakSection(state.out, weak) },
        { id: "quality", label: "Quality findings", count: (r.quality || []).length, content: qualitySection(r.quality || []) },
        { id: "defects", label: "Defect drafts", count: (r.defects || []).length, content: defectsSection(r.defects || []) },
      ])
    );
    state.out.root = panel;
    updatePickedCounts(state.out);
  }

  // ---------- user story -> test cases ----------
  function nextStoryReqId() {
    let max = 0;
    state.data.requirements.forEach((r) => {
      const m = String(r.req_id).trim().match(/^US-(\d+)$/i);
      if (m) max = Math.max(max, Number(m[1]));
    });
    return `US-${String(max + 1).padStart(3, "0")}`;
  }

  async function generateFromStory(reqId = nextStoryReqId()) {
    const s = state.story;
    if (s.running) return;
    if (!s.fields.story.trim()) {
      s.error = "Enter a user story first.";
      return render();
    }
    s.running = true;
    s.error = "";
    s.out = null;
    render();
    try {
      const result = await api("/api/story", { ...s.fields, reqId, testCases: filledRows("testCases"), rejectedTitles: state.feedback.rejectedTitles });
      state.feedback.shown += result.suggestions.length;
      s.derived = result.derived;
      s.criteria = result.criteria;
      s.requirement = result.requirement;
      s.out = {
        suggestions: result.suggestions,
        picked: new Set(result.suggestions.map((x) => x.id)),
        added: new Set(),
        ids: {},
        notice: "",
        edited: {},
        rejected: new Set(),
        editing: new Set(),
        // The story becomes a requirement too, so the new test cases stay traceable to it.
        onAdd: () => {
          const req = s.requirement;
          if (state.data.requirements.some((r) => r.req_id.trim() === req.req_id)) return;
          state.data.requirements.push({
            req_id: req.req_id,
            module: req.module,
            description: req.description,
            priority: PRIORITIES.includes(req.priority) ? req.priority : "P3",
            platform: req.platform,
            acceptance_criteria: req.acceptance_criteria,
          });
        },
      };
    } catch (error) {
      s.error = error.message;
    }
    s.running = false;
    render();
  }

  // Draft test cases for stories already saved in the Requirements tab: one story, or all of them. The drafts are
  // only for review; nothing reaches the Test Cases tab until the user saves them.
  async function generateForSaved(pick) {
    const s = state.story;
    if (s.running || !pick) return;
    const stories = filledRows("requirements").filter((r) => pick === "all" || r.req_id.trim() === pick);
    if (!stories.length) return;
    s.running = true;
    s.error = "";
    s.out = null;
    s.progress = "";
    render();
    const suggestions = [];
    const failed = [];
    for (let i = 0; i < stories.length; i++) {
      const row = stories[i];
      const reqId = row.req_id.trim();
      s.progress = `Drafting story ${i + 1} of ${stories.length}: ${reqId}`;
      render();
      if (!/^[A-Za-z0-9_.-]{1,40}$/.test(reqId)) {
        failed.push(`${reqId}: use only letters, digits, "-", "_" or "." in the story id.`);
        continue;
      }
      try {
        const result = await api("/api/story", { story: row.description, acceptanceCriteria: row.acceptance_criteria, module: row.module, platform: row.platform, priority: row.priority, reqId, testCases: filledRows("testCases"), rejectedTitles: state.feedback.rejectedTitles });
        // Draft ids restart for every story, so they are prefixed with the story id to stay unique.
        result.suggestions.forEach((x) => suggestions.push({ ...x, id: `${reqId}:${x.id}`, linkedReq: reqId }));
      } catch (error) {
        failed.push(`${reqId}: ${error.message}`);
      }
    }
    state.feedback.shown += suggestions.length;
    s.requirement = null;
    s.error = failed.join("\n");
    s.out = {
      batch: stories.length,
      suggestions,
      picked: new Set(suggestions.map((x) => x.id)),
      added: new Set(),
      ids: {},
      notice: "",
      edited: {},
      rejected: new Set(),
      editing: new Set(),
      onAdd: () => {}, // the stories are already saved in the Requirements tab
    };
    state.view.storyQuery = "";
    state.view.draftType = "all";
    s.running = false;
    s.progress = "";
    render();
  }

  function savedStoriesPicker() {
    const stories = filledRows("requirements").filter((r) => r.req_id.trim());
    if (!stories.length) return h("p", { class: "hint" }, "No saved stories yet. Upload your Word documents with Import Word on the Requirements tab, or paste a new story below.");
    const counts = new Map();
    state.data.testCases.forEach((r) => linkIds(r.linked_req).forEach((id) => counts.set(id, (counts.get(id) || 0) + 1)));
    const options = [{ value: "", label: "Select a saved story" }, { value: "all", label: `All saved stories (${stories.length})` }];
    stories.forEach((r) => {
      const id = r.req_id.trim();
      options.push({ value: id, label: `${id}${r.module ? ` - ${r.module}` : ""} (${counts.get(id) || 0} test cases saved)` });
    });
    if (!options.some((o) => o.value === state.view.savedStory)) state.view.savedStory = "";
    const pick = h("select", { id: "saved-pick", "aria-label": "Saved story to generate test cases for" }, options.map((o) => h("option", { value: o.value }, o.label)));
    pick.value = state.view.savedStory;
    pick.addEventListener("change", () => {
      state.view.savedStory = pick.value;
      rerender();
    });
    return h(
      "div",
      { class: "story-filter" },
      h("label", { for: "saved-pick" }, "Generate for your saved stories"),
      pick,
      h("button", { class: "btn primary", id: "saved-generate", disabled: state.story.running || !state.view.savedStory, onclick: () => generateForSaved(state.view.savedStory) }, state.story.running ? "Generating..." : state.view.savedStory === "all" ? "Generate for all stories" : "Generate test cases")
    );
  }

  function renderStory() {
    const s = state.story;
    const panel = $("panel-story");
    refreshDatalists();
    const field = (key, label, el, note) => {
      el.value = s.fields[key];
      el.addEventListener("input", () => {
        s.fields[key] = el.value;
        saveDraft();
      });
      return h("div", { class: "field" }, h("label", { for: `story-${key}` }, label), el, note ? h("div", { class: "note" }, note) : "");
    };
    const storyBox = h("textarea", { id: "story-story", rows: "5", placeholder: "As a viewer, I want to resume a title from where I stopped, so that I do not lose my place." });
    const criteriaBox = h("textarea", { id: "story-acceptanceCriteria", rows: "5", placeholder: "Optional. One per line, for example:\nIf the user finished the title, no prompt is shown.\nPlayback restarts within 3 seconds when the user chooses Resume." });
    const moduleBox = h("input", { id: "story-module", type: "text", list: "dl-modules", placeholder: "For example Playback" });
    const platformBox = h("input", { id: "story-platform", type: "text", placeholder: "For example Web, Android" });
    const priorityBox = h("select", { id: "story-priority" }, PRIORITIES.map((p) => h("option", { value: p }, p)));

    const children = [
      h("h2", {}, "User story to test cases"),
      h("p", { class: "hint" }, "The agent drafts positive, negative, per-platform and OTT-specific test cases for a user story. Pick one of your saved stories (or all of them), or paste a new story. Review the drafts, then save the ones you want to the Test Cases tab, where they sit under their story."),
      savedStoriesPicker(),
      h("h3", {}, "Or paste a new user story"),
      field("story", "User story", storyBox),
      field("acceptanceCriteria", "Acceptance criteria (optional)", criteriaBox, "Leave empty and the agent derives them from the story."),
      h("div", { class: "form-grid" }, field("module", "Module", moduleBox), field("platform", "Platforms", platformBox, "Each named platform gets its own test case."), field("priority", "Priority", priorityBox)),
      h("div", { class: "toolbar" }, h("button", { class: "btn primary", id: "story-generate", onclick: () => generateFromStory(), disabled: s.running }, s.running ? "Generating..." : "Generate test cases")),
    ];
    if (s.error) children.push(h("div", { class: "error-box", role: "alert", style: "white-space: pre-wrap" }, s.error));
    if (s.running) children.push(h("p", {}, h("span", { class: "spinner" }), s.progress || "Drafting test cases..."));
    if (s.out) {
      const drafts = s.out.suggestions;
      const types = [...new Set(drafts.map((d) => d.scenarioType).filter(Boolean))];
      if (state.view.draftType !== "all" && !types.includes(state.view.draftType)) state.view.draftType = "all";
      const typePick = h("select", { id: "draft-type", "aria-label": "Show drafted test cases of this type" }, [{ value: "all", label: "All types" }, ...types.map((t) => ({ value: t, label: scenarioLabel(t) }))].map((o) => h("option", { value: o.value }, o.label)));
      typePick.value = state.view.draftType;
      typePick.addEventListener("change", () => {
        state.view.draftType = typePick.value;
        rerender();
      });
      const search = h("input", { type: "search", id: "story-search", placeholder: "Search drafted test cases", "aria-label": "Search drafted test cases" });
      search.value = state.view.storyQuery || "";
      search.addEventListener("input", () => {
        state.view.storyQuery = search.value;
        rerender("story-search", search.selectionStart);
      });
      children.push(
        s.out.notice ? h("div", { class: "notice", role: "status" }, s.out.notice) : "",
        h("div", { class: "story-filter" }, h("label", { for: "draft-type" }, "Show drafted cases"), typePick, search),
        draftsSection(s.out, drafts, {
          id: "story",
          heading: s.out.batch ? `Test cases drafted from ${s.out.batch === 1 ? "your story" : `${s.out.batch} of your saved stories`} (${drafts.length})` : `Test cases drafted from this story (${drafts.length})`,
          hint: s.out.batch ? "Tick the ones you want, then save them. They go to the Test Cases tab under their own story." : "Tick the ones you want. Saving them also adds this story to the Requirements tab.",
          fileName: "story_test_cases.xlsx",
          query: state.view.storyQuery,
          type: state.view.draftType,
        })
      );
      if (!drafts.length) children.push(h("p", { class: "hint" }, "No test cases could be drafted. Add acceptance criteria and try again."));
    }
    panel.replaceChildren(...children);
    if (s.out) {
      s.out.root = panel;
      updatePickedCounts(s.out);
    }
  }

  // ---------- requirement change impact ----------
  const KIND_LABELS = { added: "Added", modified: "Reworded", removed: "Removed" };
  const IMPACT_COLUMNS = ["Requirement ID", "Type", "Section", "Old criterion", "New criterion", "Test case", "Action", "Details"];

  const currentRequirement = (id) => filledRows("requirements").find((r) => r.req_id.trim() === id);

  // Start from the requirement as it is now, so the user only edits what actually changed.
  function selectChangeRequirement(id) {
    const c = state.change;
    const req = currentRequirement(id);
    c.fields.reqId = id;
    c.fields.description = req ? req.description : "";
    c.fields.acceptanceCriteria = req ? req.acceptance_criteria : "";
    c.result = null;
    c.out = null;
    c.error = "";
  }

  async function analyseChange() {
    const c = state.change;
    if (c.running) return;
    if (!c.fields.reqId || !currentRequirement(c.fields.reqId)) {
      c.error = "Pick a requirement first.";
      return render();
    }
    if (!c.fields.acceptanceCriteria.trim()) {
      c.error = "Enter the new acceptance criteria.";
      return render();
    }
    c.running = true;
    c.error = "";
    c.result = null;
    c.out = null;
    render();
    try {
      const result = await api("/api/impact", { ...c.fields, requirements: filledRows("requirements"), testCases: filledRows("testCases"), rejectedTitles: state.feedback.rejectedTitles });
      state.feedback.shown += result.suggestions.filter((s) => s.type === "New").length;
      c.result = result;
      state.view.change = "changes";
      c.out = {
        suggestions: result.suggestions,
        picked: new Set(result.suggestions.filter((s) => s.type === "Update" || s.type === "New").map((s) => s.id)),
        added: new Set(),
        ids: {},
        notice: "",
        edited: {},
        rejected: new Set(),
        editing: new Set(),
      };
    } catch (error) {
      c.error = error.message;
    }
    c.running = false;
    render();
  }

  // Put the new wording into the Requirements tab so later runs analyse the new version.
  function adoptNewVersion() {
    const c = state.change;
    const row = state.data.requirements.find((r) => r.req_id.trim() === c.result.requirement.req_id);
    if (!row) return;
    row.description = c.result.requirement.description;
    row.acceptance_criteria = c.result.requirement.acceptance_criteria;
    redraw(c.out, "The Requirements tab now holds the new version of this requirement.");
  }

  function impactRows(result) {
    const reqId = result.requirement.req_id;
    const changed = result.changes.filter((x) => x.kind !== "unchanged").map((x) => [reqId, `Criterion ${KIND_LABELS[x.kind].toLowerCase()}`, x.area, x.oldText, x.newText, "", "", x.kind === "modified" ? [x.removedWords.length ? `Removed: ${x.removedWords.join(" ")}` : "", x.addedWords.length ? `Added: ${x.addedWords.join(" ")}` : ""].filter(Boolean).join("; ") : ""]);
    const tests = result.suggestions.filter((s) => s.type === "Update" || s.type === "Review").map((s) => [reqId, "Test case", "", "", "", s.tcId, s.type === "Update" ? "Update expected result" : "Review or retire", s.rationale]);
    return [...changed, ...tests];
  }

  function renderChange() {
    const c = state.change;
    const panel = $("panel-change");
    const reqs = filledRows("requirements").filter((r) => r.req_id.trim());
    if (reqs.length && !currentRequirement(c.fields.reqId)) selectChangeRequirement(reqs[0].req_id.trim());

    const field = (label, el, note) => h("div", { class: "field" }, h("label", { for: el.id }, label), el, note ? h("div", { class: "note" }, note) : "");
    const picker = h("select", { id: "change-req" }, reqs.map((r) => h("option", { value: r.req_id.trim() }, `${r.req_id.trim()} - ${r.module.trim()}`)));
    picker.value = c.fields.reqId;
    picker.addEventListener("change", () => {
      selectChangeRequirement(picker.value);
      saveDraft();
      render();
    });
    const bind = (el, key) => {
      el.value = c.fields[key];
      el.addEventListener("input", () => {
        c.fields[key] = el.value;
        saveDraft();
      });
      return el;
    };
    const descBox = bind(h("textarea", { id: "change-description", rows: "3" }), "description");
    const criteriaBox = bind(h("textarea", { id: "change-criteria", rows: "7" }), "acceptanceCriteria");

    const children = [
      h("h2", {}, "Requirement change impact"),
      h("p", { class: "hint" }, "Edit the requirement below. The agent shows which test cases to update or retire and which new ones to add."),
    ];
    if (!reqs.length) {
      children.push(h("div", { class: "empty-state" }, "Add a requirement in the Requirements tab first."));
      panel.replaceChildren(...children);
      return;
    }
    children.push(
      field("Requirement", picker),
      field("Description (new version)", descBox),
      field("Acceptance criteria (new version)", criteriaBox, "Reword, delete or add criteria. Keep the line breaks."),
      h("div", { class: "toolbar" },
        h("button", { class: "btn primary", id: "change-analyse", onclick: analyseChange, disabled: c.running }, c.running ? "Analysing..." : "Analyse impact"),
        h("button", { class: "btn", onclick: () => {
          selectChangeRequirement(c.fields.reqId);
          saveDraft();
          render();
        } }, "Reset to current version"))
    );
    if (c.error) children.push(h("div", { class: "error-box", role: "alert" }, c.error));
    if (c.running) children.push(h("p", {}, h("span", { class: "spinner" }), "Comparing the two versions..."));
    if (c.result && c.out) {
      const r = c.result;
      const s = r.summary;
      const changed = r.changes.filter((x) => x.kind !== "unchanged");
      const impacts = r.suggestions.filter((x) => x.type === "Update" || x.type === "Review");
      const drafts = r.suggestions.filter((x) => x.type === "New");
      const changeRows = changed.map((x) =>
        h(
          "tr",
          {},
          h("td", {}, h("span", { class: `kind kind-${x.kind}` }, KIND_LABELS[x.kind])),
          h("td", {}, x.area || ""),
          h("td", { class: "pre" }, x.oldText || ""),
          h("td", { class: "pre" }, x.newText || "", x.kind === "modified" ? h("div", { class: "muted" }, [x.removedWords.length ? `Removed: ${x.removedWords.join(" ")}` : "", x.addedWords.length ? `Added: ${x.addedWords.join(" ")}` : ""].filter(Boolean).join("  |  ")) : "")
        )
      );
      children.push(
        h("h3", { class: "result-title" }, "Impact"),
        h("div", { class: "cards" }, card(String(s.added), "Criteria added", "good"), card(String(s.modified), "Criteria reworded", "warn"), card(String(s.removed), "Criteria removed", "bad"), card(`${s.toUpdate} / ${s.toReview}`, "Test cases to update / review", "brand"), card(String(s.newDrafts), "New test cases drafted", "violet")),
        h("div", { class: "toolbar" },
          h("button", { class: "btn", onclick: () => adoptNewVersion() }, "Use the new version in the Requirements tab"),
          h("span", { class: "spacer" }),
          h("button", { class: "btn", onclick: () => downloadExcel("requirement_change_impact.xlsx", IMPACT_COLUMNS, impactRows(r), "Impact") }, "Download impact list as Excel")),
        c.out.notice ? h("div", { class: "notice", role: "status" }, c.out.notice) : "",
        changed.length ? "" : h("p", { class: "hint" }, "No acceptance criterion changed, so no test case is affected."),
        subTabs("change", [
          {
            id: "changes",
            label: "What changed",
            count: changed.length,
            content: changed.length
              ? h("div", { class: "section sec-change" }, h("h3", {}, `What changed in the requirement (${changed.length})`), h("div", { class: "table-wrap" }, h("table", { class: "result" }, h("thead", {}, h("tr", {}, ...["Change", "Section", "Before", "After"].map((t) => h("th", {}, t)))), h("tbody", {}, changeRows))))
              : "",
          },
          {
            id: "impactUpdates",
            label: "Test cases affected",
            count: impacts.length,
            content: weakSection(c.out, impacts, {
              id: "impactUpdates",
              heading: `Existing test cases affected (${impacts.length})`,
              hint: "Reworded criteria: tick and apply the new wording. Removed criteria: review or retire the test case.",
            }),
          },
          {
            id: "impactNew",
            label: "New test cases",
            count: drafts.length,
            content: draftsSection(c.out, drafts, {
              id: "impactNew",
              heading: `New test cases for the change (${drafts.length} drafted)`,
              hint: "For criteria that were added, or reworded and not checked by any test case.",
              fileName: "change_new_test_cases.xlsx",
            }),
          },
        ])
      );
      if (!impacts.length && !drafts.length && changed.length) children.push(h("p", { class: "hint" }, "The changes did not affect any existing test case and need no new one."));
    }
    panel.replaceChildren(...children);
    if (c.out) {
      c.out.root = panel;
      updatePickedCounts(c.out);
    }
  }

  // ---------- risk bot ----------
  // The bot's memory is simply the Requirements, Test Cases and Execution Results tabs: every question sends them along,
  // so the answers always reflect what is tracked right now. Nothing is stored on the server.
  const BOT_PROMPTS = ["Which stories are riskiest?", "What is failing?", "Which criteria have no tests?", "What can you do?"];
  const asList = (v) => (Array.isArray(v) ? v : []);

  async function askBot(text) {
    const b = state.bot;
    const message = String(text || "").trim();
    if (b.running || !message) return;
    b.messages.push({ role: "user", text: message, at: new Date().toISOString() });
    b.messages = b.messages.slice(-MAX_BOT_MESSAGES);
    b.input = "";
    b.running = true;
    saveDraft();
    render();
    try {
      const reply = await api("/api/bot", { message, ...b.fields, requirements: filledRows("requirements"), testCases: filledRows("testCases"), executions: filledRows("executions") });
      b.messages.push({ role: "bot", text: reply.text, card: reply.card, requirement: reply.requirement, story: reply.intent === "assess" ? message : undefined, at: new Date().toISOString(), fresh: true });
    } catch (error) {
      b.messages.push({ role: "bot", text: error.message, failed: true, at: new Date().toISOString(), fresh: true });
    }
    b.messages = b.messages.slice(-MAX_BOT_MESSAGES);
    b.running = false;
    saveDraft();
    render();
  }

  // Add the assessed story to the Requirements tab so later answers include it.
  function trackStory(msg) {
    if (msg.tracked || !msg.requirement) return;
    const req = msg.requirement;
    const reqId = nextStoryReqId();
    state.data.requirements.push({
      req_id: reqId,
      module: req.module,
      description: req.description,
      priority: PRIORITIES.includes(req.priority) ? req.priority : "P3",
      platform: req.platform,
      acceptance_criteria: req.acceptance_criteria,
    });
    msg.tracked = reqId;
    saveDraft();
    render();
  }

  function draftFromBot(msg) {
    const req = msg.requirement || {};
    state.story.fields = { story: msg.story || req.description || "", acceptanceCriteria: msg.story ? "" : req.acceptance_criteria || "", module: req.module || "", platform: req.platform || "", priority: PRIORITIES.includes(req.priority) ? req.priority : "P3" };
    saveDraft();
    state.tab = "story";
    generateFromStory(msg.tracked || undefined);
  }

  const bandOf = (score) => (score >= 70 ? "Critical" : score >= 50 ? "High" : score >= 30 ? "Medium" : "Low");

  function botList(title, items, className = "") {
    return items.length ? h("div", { class: `bot-block ${className}` }, h("h5", {}, title), items) : "";
  }

  function assessmentCard(msg) {
    const c = msg.card;
    const risk = c.risk || { score: 0, band: "Low", factors: [] };
    const reqIdText = (x) => h("span", { class: "strong" }, x);
    const conflicts = asList(c.conflicts).map((x) =>
      h(
        "li",
        {},
        h("span", { class: `pill kind-${x.kind}` }, x.kind === "conflict" ? "Conflict" : x.kind === "duplicate" ? "Duplicate" : "Overlap"),
        " with ",
        reqIdText(x.storyId),
        h("div", { class: "quote" }, `New: ${x.newCriterion}`),
        h("div", { class: "quote" }, `Tracked: ${x.existingCriterion}`),
        x.detail ? h("div", { class: "muted" }, x.detail) : ""
      )
    );
    const related = asList(c.related).map((x) =>
      h(
        "li",
        {},
        reqIdText(x.reqId),
        ` (${x.module}) `,
        h("span", { class: `pill band-${x.band}` }, `${x.score} ${x.band}`),
        h("span", { class: "muted" }, ` ${x.relatedness}% alike, ${x.tests} test case(s)${x.failing ? `, ${x.failing} failing` : ""}${x.shared && x.shared.length ? `, shares: ${x.shared.join(", ")}` : ""}`)
      )
    );
    const regression = asList(c.regression).map((x) => h("li", {}, reqIdText(x.tcId), " ", statusPill(x.status), " ", x.title, h("div", { class: "muted" }, x.reason)));
    return h(
      "div",
      { class: "assess" },
      h(
        "div",
        { class: "assess-head" },
        h("div", { class: `gauge band-${risk.band}`, "aria-label": `Risk ${risk.score} of 100, ${risk.band}` }, h("span", { class: "gauge-score" }, String(risk.score)), h("span", { class: "gauge-of" }, "/ 100")),
        h(
          "div",
          {},
          h("div", { class: "assess-band" }, `${risk.band} risk`),
          h("div", { class: "muted" }, `${c.newTestCases || 0} new test case(s) needed${c.derived ? "; acceptance criteria were derived from the story" : ""}`),
          c.moduleFrom ? h("div", { class: "muted" }, `Module taken from ${c.moduleFrom}`) : ""
        )
      ),
      h(
        "div",
        { class: "factors" },
        asList(risk.factors).map((f) =>
          h(
            "div",
            { class: "factor" },
            h("div", { class: "factor-top" }, h("span", { class: "strong" }, f.label), h("span", { class: "muted" }, `${f.points} / ${f.max}`)),
            h("div", { class: `meter tone-${bandOf((f.points / f.max) * 100)}` }, h("span", { style: `width:${f.max ? Math.round((f.points / f.max) * 100) : 0}%` })),
            h("div", { class: "muted" }, f.detail)
          )
        )
      ),
      botList("Conflicts with tracked stories", conflicts.length ? [h("ul", { class: "plain" }, conflicts)] : [], "bot-conflicts"),
      botList("Related tracked stories", related.length ? [h("ul", { class: "plain" }, related)] : []),
      botList(`Existing test cases to re-run (${c.regressionTotal || regression.length})`, regression.length ? [h("ul", { class: "plain" }, regression)] : []),
      botList("Questions for the product owner", asList(c.questions).length ? [h("ul", { class: "plain" }, asList(c.questions).map((q) => h("li", {}, q)))] : []),
      botList("Next actions", asList(c.actions).length ? [h("ol", { class: "plain-ol" }, asList(c.actions).map((a) => h("li", {}, a)))] : []),
      msg.requirement
        ? h(
            "div",
            { class: "toolbar" },
            h("button", { class: "btn primary", disabled: Boolean(msg.tracked), onclick: () => trackStory(msg) }, msg.tracked ? `Tracked as ${msg.tracked}` : "Track this story"),
            h("button", { class: "btn", onclick: () => draftFromBot(msg) }, "Draft test cases")
          )
        : ""
    );
  }

  function tableAnswerCard(c) {
    const columns = asList(c.columns);
    return h(
      "div",
      { class: "bot-table" },
      h("h5", {}, c.title),
      h("div", { class: "table-wrap" }, h("table", { class: "result" }, h("thead", {}, h("tr", {}, columns.map((t) => h("th", {}, t)))), h("tbody", {}, asList(c.rows).map((row) => h("tr", {}, asList(row).map((cell) => h("td", { class: "pre" }, String(cell)))))))),
      c.note ? h("p", { class: "muted" }, c.note) : ""
    );
  }

  const clock = (at) => (at ? new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "");
  const botAvatar = (large) => h("div", { class: `avatar${large ? " lg" : ""}`, "aria-hidden": "true" }, h("span", {}));

  function botMessage(msg) {
    const card = msg.card && msg.card.type === "assessment" ? assessmentCard(msg) : msg.card && msg.card.type === "table" ? tableAnswerCard(msg.card) : "";
    const meta = [msg.role === "bot" ? "Risk Bot" : "You", clock(msg.at)].filter(Boolean).join(" \u00b7 ");
    return h(
      "div",
      { class: `msg msg-${msg.role}${msg.failed ? " failed" : ""}${msg.fresh ? " fresh" : ""}` },
      msg.role === "bot" ? botAvatar() : "",
      h("div", { class: "msg-body" }, h("div", { class: "bubble" }, h("div", { class: "msg-text pre" }, msg.text), card), h("div", { class: "msg-meta" }, meta))
    );
  }

  // Shown while the bot works: shimmering placeholder lines instead of a plain spinner.
  function thinkingBubble(counts) {
    return h(
      "div",
      { class: "msg msg-bot thinking", role: "status" },
      botAvatar(),
      h(
        "div",
        { class: "msg-body" },
        h("div", { class: "bubble skeleton" }, h("div", { class: "sk-line w1" }), h("div", { class: "sk-line w2" }), h("div", { class: "sk-line w3" }), h("div", { class: "sk-label" }, `Checking ${counts[0][0]} ${counts[0][1]}, ${counts[1][0]} test cases and ${counts[2][0]} results`))
      )
    );
  }

  function renderBot() {
    const b = state.bot;
    const panel = $("panel-bot");
    refreshDatalists();
    const counts = [
      [filledRows("requirements").length, filledRows("requirements").length === 1 ? "story" : "stories"],
      [filledRows("testCases").length, "test cases"],
      [filledRows("executions").length, "execution results"],
    ];
    const bind = (el, key) => {
      el.value = b.fields[key];
      el.addEventListener("input", () => {
        b.fields[key] = el.value;
        saveDraft();
      });
      return el;
    };
    const input = h("textarea", { id: "bot-input", rows: "3", placeholder: "Paste a new user story (add \"Acceptance Criteria:\" and the criteria on new lines), or ask a question such as: Which stories are riskiest?" });
    input.value = b.input;
    input.addEventListener("input", () => (b.input = input.value));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        askBot(input.value);
      }
    });
    const priority = bind(h("select", { id: "bot-priority", "aria-label": "Priority" }, [h("option", { value: "" }, "Priority: auto"), ...PRIORITIES.map((p) => h("option", { value: p }, p))]), "priority");

    const greeting = h("div", { class: "msg msg-bot" }, botAvatar(), h("div", { class: "msg-body" }, h("div", { class: "bubble" }, h("div", { class: "msg-text pre" }, counts[0][0] ? `Hi. I am tracking ${counts[0][0]} ${counts[0][1]} with ${counts[1][0]} test cases. Paste a new story and I will score its risk, or ask me which stories are riskiest.` : "Hi. I track your user stories and test cases and tell you how risky a new story is. Add your stories in the Requirements tab and their test cases in the Test Cases tab (import the Excel file), then paste a new story here."))));
    const chat = h("div", { class: "chat", id: "bot-chat", role: "log", "aria-live": "polite" }, greeting, b.messages.map(botMessage), b.running ? thinkingBubble(counts) : "");

    panel.replaceChildren(
      h(
        "div",
        { class: "bot-head" },
        botAvatar(true),
        h(
          "div",
          { class: "bot-title" },
          h("h2", {}, "Risk Bot"),
          h("p", { class: "hint" }, h("span", { class: `status-dot${b.running ? " busy" : ""}`, "aria-hidden": "true" }), b.running ? "Analysing against your tracked data..." : "Ready. Answers use only the stories and test cases in your tabs, on this computer.")
        )
      ),
      h(
        "div",
        { class: "bot-know" },
        counts.map(([n, label]) => h("span", { class: "pill know" }, h("strong", {}, String(n)), ` ${label}`)),
        h("span", { class: "spacer" }),
        b.messages.length
          ? h("button", { class: "btn link", onclick: () => {
              b.messages = [];
              saveDraft();
              render();
            } }, "Clear chat")
          : ""
      ),
      chat,
      h("div", { class: "chips" }, BOT_PROMPTS.map((p) => h("button", { class: "chip", disabled: b.running, onclick: () => askBot(p) }, p))),
      h(
        "div",
        { class: "bot-compose" },
        input,
        h("div", { class: "bot-options" }, bind(h("input", { id: "bot-module", type: "text", list: "dl-modules", placeholder: "Module (optional)", "aria-label": "Module" }), "module"), bind(h("input", { id: "bot-platform", type: "text", placeholder: "Platforms (optional)", "aria-label": "Platforms" }), "platform"), priority, h("button", { class: "btn primary", id: "bot-send", disabled: b.running, onclick: () => askBot(input.value) }, b.running ? "Thinking..." : "Send")),
        h("div", { class: "note muted" }, "Enter sends. Shift+Enter adds a new line. Module, platforms and priority apply to a new story only.")
      )
    );
    // Show the start of the newest answer (its score is at the top); while waiting, show the end of the chat.
    const last = chat.lastElementChild;
    chat.scrollTop = !b.running && last && last.classList.contains("msg-bot") && b.messages.length ? Math.max(0, last.offsetTop - 8) : chat.scrollHeight;
    b.messages.forEach((m) => delete m.fresh); // the sheen plays once, on the first render of an answer
    if (!b.running) input.focus({ preventScroll: true });
  }

  // ---------- start ----------
  // Restore the saved copy from this computer when the browser has nothing (a cleared or different browser),
  // and drop the old dummy rows. Saving to the computer starts only after this has been read.
  async function restoreWorkspace() {
    try {
      // Always read it first: this also proves the server has the save route before anything is written to it.
      const saved = await api("/api/workspace");
      if (saved.data && !filledRows("requirements").length && !filledRows("testCases").length) {
        DATA_TABLES.forEach((t) => (state.data[t] = normalizeRows(t, saved.data[t])));
      }
      await removeSampleRows();
      workspaceReady = true;
      writeDraft();
      render();
      await saveWorkspace(); // keeps a copy of what this browser already holds
    } catch (error) {
      savedNote(`The saved copy on this computer could not be read: ${error.message}`);
    }
  }

  async function init() {
    loadDraft();
    render();
    restoreWorkspace();
    try {
      state.status = await api("/api/status");
      renderBanner();
    } catch (error) {
      // The banner stays in its default state if the status call fails.
    }
  }
  init();
})();
