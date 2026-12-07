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
      hint: "One row per requirement. Separate acceptance criteria with a semicolon or a new line.",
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
      hint: "Your existing manual test cases. Linking a requirement is optional; unlinked cases are matched by meaning.",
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
        { key: "executed_on", label: "Executed on", type: "text", placeholder: "YYYY-MM-DD", width: 120 },
        { key: "duration_min", label: "Minutes", type: "number", width: 80 },
      ],
    },
  };
  const DATA_TABLES = Object.keys(SCHEMA);
  const TABS = [...DATA_TABLES, "story", "change", "results"];
  const TAB_LABELS = { story: "User Story", change: "Requirement Change", results: "Results" };

  const state = {
    tab: "requirements",
    data: { requirements: [], testCases: [], executions: [] },
    out: null, // drafts from the last run (see "drafted test cases")
    change: { fields: { reqId: "", description: "", acceptanceCriteria: "" }, running: false, error: "", result: null, out: null },
    feedback: emptyFeedback(),
    view: { results: "overview", change: "changes" }, // which sub-tab is open on the Results and Requirement Change tabs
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
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ data: state.data, story: state.story.fields, change: state.change.fields, feedback: state.feedback }));
    } catch (error) {
      // Storage can be unavailable (private mode); the app still works without a draft.
    }
  }
  function saveDraft() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(writeDraft, 300);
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
      h("button", { class: "btn", onclick: loadSample }, "Load sample data"),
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
    ["data", "story", "change", "results"].forEach((p) => ($(`panel-${p}`).hidden = true));
    if (DATA_TABLES.includes(state.tab)) {
      $("panel-data").hidden = false;
      renderDataPanel(state.tab);
    } else if (state.tab === "story") {
      $("panel-story").hidden = false;
      renderStory();
    } else if (state.tab === "change") {
      $("panel-change").hidden = false;
      renderChange();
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
    } else {
      el = h("input", { ...common, type: col.type === "number" ? "number" : "text", min: col.type === "number" ? "0" : false, placeholder: col.placeholder || false, list: col.list ? `dl-${col.list}` : false });
    }
    el.value = value;
    return el;
  }

  function renderDataPanel(table) {
    const spec = SCHEMA[table];
    const panel = $("panel-data");
    refreshDatalists();
    const rows = state.data[table];

    const fileInput = h("input", { type: "file", accept: ".csv,.xlsx,text/csv", hidden: true, id: "import-file" });
    fileInput.addEventListener("change", () => importCsv(table, fileInput));

    const grid = h(
      "table",
      { class: "grid", "aria-label": spec.label },
      h("thead", {}, h("tr", {}, ...spec.columns.map((c) => h("th", { style: `min-width:${c.width || 100}px` }, c.label, c.required ? " *" : "")), h("th", {}, ""))),
      h(
        "tbody",
        {},
        rows.map((row, i) =>
          h(
            "tr",
            {},
            ...spec.columns.map((c) => h("td", {}, cellControl(table, c, i, row[c.key]))),
            h("td", { class: "row-actions" }, h("button", { class: "btn", title: "Delete row", "aria-label": `Delete row ${i + 1}`, onclick: () => deleteRow(table, i) }, "\u00d7"))
          )
        )
      )
    );
    grid.addEventListener("input", onCellEdit);
    grid.addEventListener("change", onCellEdit);

    panel.replaceChildren(
      h("h2", {}, spec.label),
      h("p", { class: "hint" }, spec.hint),
      h(
        "div",
        { class: "toolbar" },
        h("button", { class: "btn primary", onclick: () => addRow(table) }, "+ Add row"),
        h("button", { class: "btn", onclick: () => fileInput.click() }, "Import CSV / Excel"),
        h("button", { class: "btn", onclick: () => exportCsv(table) }, "Export CSV"),
        h("span", { class: "spacer" }),
        h("button", { class: "btn danger", onclick: () => clearTable(table) }, "Clear table"),
        fileInput
      ),
      h("div", { id: "issues-box" }),
      rows.length ? h("div", { class: "table-wrap" }, grid) : h("div", { class: "empty-state" }, `No ${spec.label.toLowerCase()} yet. Add a row, import a CSV, or load the sample data.`)
    );
    updateValidationUI();
  }

  function onCellEdit(event) {
    const t = event.target;
    if (!t.dataset || !t.dataset.table) return;
    state.data[t.dataset.table][Number(t.dataset.row)][t.dataset.key] = t.value;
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
    const problems = errors[state.tab];
    const notes = warnings[state.tab];
    if (!problems.length && !notes.length) {
      box.replaceChildren();
      return;
    }
    box.replaceChildren(
      h(
        "div",
        { class: "issues" },
        problems.length ? h("strong", {}, "Fix before running:") : null,
        problems.length ? h("ul", {}, problems.slice(0, 8).map((m) => h("li", {}, m))) : null,
        notes.length ? h("strong", {}, "Heads up:") : null,
        notes.length ? h("ul", {}, notes.slice(0, 8).map((m) => h("li", {}, m))) : null
      )
    );
  }

  function addRow(table) {
    state.data[table].push(newRow(table));
    saveDraft();
    render();
    const wrap = document.querySelector("#panel-data .table-wrap");
    if (wrap) wrap.scrollTop = wrap.scrollHeight;
    const rows = document.querySelectorAll("#panel-data tbody tr");
    const first = rows.length ? rows[rows.length - 1].querySelector("input, textarea") : null;
    if (first) first.focus();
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
    saveDraft();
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

  async function loadSample() {
    const hasData = DATA_TABLES.some((t) => state.data[t].length);
    if (hasData && !confirm("Replace what you have entered with the sample data?")) return;
    try {
      const sample = await api("/api/sample");
      DATA_TABLES.forEach((t) => (state.data[t] = normalizeRows(t, sample[t])));
      saveDraft();
      render();
    } catch (error) {
      alert(`Could not load the sample data: ${error.message}`);
    }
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
  function addDrafts(src) {
    const drafts = src.suggestions.filter((s) => s.type === "New" && src.picked.has(s.id) && !src.added.has(s.id) && !src.rejected.has(s.id));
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

  function exportDrafts(src, fileName) {
    const chosen = src.suggestions.filter((s) => s.type === "New" && src.picked.has(s.id) && !src.rejected.has(s.id));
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
      const n = src.suggestions.filter((s) => s.type === type && src.picked.has(s.id) && !src.added.has(s.id)).length;
      el.textContent = String(n);
      el.closest("button").disabled = n === 0;
    });
  }

  function draftsSection(src, drafts, { id, heading, hint, fileName }) {
    if (!drafts.length) return "";
    const visible = drafts.filter((s) => !src.rejected.has(s.id));
    const selectable = visible.filter((s) => !src.added.has(s.id));
    const toolbar = h(
      "div",
      { class: "toolbar" },
      h("button", { class: "btn primary", onclick: () => {
        const n = addDrafts(src);
        redraw(src, `${n} test case(s) added to the Test Cases tab. Run the agent again to refresh coverage.`);
      } }, "Add selected to Test Cases (", h("span", { "data-pick-count": "New" }, "0"), ")"),
      h("button", { class: "btn", onclick: () => {
        selectable.forEach((s) => src.picked.add(s.id));
        redraw(src, src.notice);
      } }, "Select all"),
      h("button", { class: "btn", onclick: () => {
        selectable.forEach((s) => src.picked.delete(s.id));
        redraw(src, src.notice);
      } }, "Clear selection"),
      h("span", { class: "spacer" }),
      h("button", { class: "btn", onclick: () => exportDrafts(src, fileName) }, "Download selected as Excel")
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
        h("td", {}, h("div", {}, s.reqId), s.area ? h("div", { class: "muted" }, s.area) : "", s.platform ? h("div", { class: "muted" }, `Platform: ${s.platform}`) : ""),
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
    const hidden = drafts.length - visible.length;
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
        : ""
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

  async function generateFromStory() {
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
      const reqId = nextStoryReqId();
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
      h("p", { class: "hint" }, "Paste a user story. The agent drafts positive, negative, per-platform and OTT-specific test cases."),
      field("story", "User story", storyBox),
      field("acceptanceCriteria", "Acceptance criteria (optional)", criteriaBox, "Leave empty and the agent derives them from the story."),
      h("div", { class: "form-grid" }, field("module", "Module", moduleBox), field("platform", "Platforms", platformBox, "Each named platform gets its own test case."), field("priority", "Priority", priorityBox)),
      h("div", { class: "toolbar" }, h("button", { class: "btn primary", id: "story-generate", onclick: generateFromStory, disabled: s.running }, s.running ? "Generating..." : "Generate test cases")),
    ];
    if (s.error) children.push(h("div", { class: "error-box", role: "alert" }, s.error));
    if (s.running) children.push(h("p", {}, h("span", { class: "spinner" }), "Drafting test cases..."));
    if (s.out) {
      const drafts = s.out.suggestions;
      children.push(
        s.out.notice ? h("div", { class: "notice", role: "status" }, s.out.notice) : "",
        draftsSection(s.out, drafts, {
          id: "story",
          heading: `Test cases drafted from the story (${drafts.length})`,
          hint: "Tick the ones you want. Adding them also adds the story to your Requirements tab.",
          fileName: "story_test_cases.xlsx",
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

  // ---------- start ----------
  async function init() {
    loadDraft();
    render();
    try {
      state.status = await api("/api/status");
      renderBanner();
    } catch (error) {
      // The banner stays in its default state if the status call fails.
    }
  }
  init();
})();
