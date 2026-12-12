// Expense Inbox - v1
// Zero dependencies. No AI SDKs, no AI keys. Claude does the reading of receipts;
// this app stores, lets a person review/edit, and exports.
//
// Env vars:
//   APP_PASSWORD  - password for the web UI (default: "changeme", change it!)
//   API_TOKEN     - bearer token for the API that the MCP server will call later
//   PORT          - default 3000

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const APP_PASSWORD = process.env.APP_PASSWORD || "changeme";
const API_TOKEN = process.env.API_TOKEN || "dev-token-change-me";
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
const SESSION_SECRET = crypto.randomBytes(16).toString("hex");

const CATEGORIES = ["Travel", "Meals", "Software", "Equipment", "Fuel", "Office", "Other"];
const STATUSES = ["needs_review", "approved"];

// ---------- storage ----------
function loadData() {
  if (!fs.existsSync(DATA_FILE)) return { expenses: [], nextId: 1 };
  return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
}
function saveData(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

function validate(input) {
  const errors = [];
  const amount = Number(input.amount);
  if (!input.merchant || typeof input.merchant !== "string") errors.push("merchant is required");
  if (!Number.isFinite(amount) || amount < 0) errors.push("amount must be a number >= 0");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date || "")) errors.push("date must be YYYY-MM-DD");
  const category = input.category || "Other";
  if (!CATEGORIES.includes(category)) errors.push(`category must be one of ${CATEGORIES.join(", ")}`);
  return { errors, clean: {
    merchant: String(input.merchant || "").trim(),
    amount: Math.round(amount * 100) / 100,
    currency: (input.currency || "USD").toUpperCase().slice(0, 3),
    date: input.date,
    category,
    note: String(input.note || "").slice(0, 500),
  }};
}

function createExpense(input, source) {
  const data = loadData();
  const { errors, clean } = validate(input);
  if (errors.length) return { error: errors.join("; ") };
  const expense = {
    id: data.nextId++,
    ...clean,
    status: "needs_review",
    source, // "web" or "claude" (set by the API/MCP path)
    created_at: new Date().toISOString(),
  };
  data.expenses.push(expense);
  saveData(data);
  return { expense };
}

// ---------- auth ----------
function sign(value) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("hex");
}
function isLoggedIn(req) {
  const cookie = (req.headers.cookie || "").split(";").map(s => s.trim())
    .find(s => s.startsWith("session="));
  if (!cookie) return false;
  const value = cookie.slice("session=".length);
  return value === sign("ok");
}
function apiAuthorized(req) {
  const h = req.headers.authorization || "";
  return h === `Bearer ${API_TOKEN}`;
}

// ---------- helpers ----------
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", c => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}
function send(res, status, body, type = "text/html; charset=utf-8", headers = {}) {
  res.writeHead(status, { "Content-Type": type, ...headers });
  res.end(body);
}
function redirect(res, location, headers = {}) {
  res.writeHead(302, { Location: location, ...headers });
  res.end();
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function formData(body) {
  return Object.fromEntries(new URLSearchParams(body));
}

// ---------- pages ----------
const css = `
body{font-family:system-ui,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;color:#222}
h1{font-size:1.4rem}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:.45rem;border-bottom:1px solid #ddd;font-size:.95rem}
.needs_review{background:#fff7e0}
.pill{padding:.1rem .5rem;border-radius:999px;font-size:.8rem;background:#eee}
input,select,textarea{padding:.4rem;margin:.2rem 0;width:100%;box-sizing:border-box}
button,.btn{padding:.45rem .9rem;cursor:pointer;background:#2b5cff;color:#fff;border:0;border-radius:4px;text-decoration:none;display:inline-block}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:.6rem}
.muted{color:#777;font-size:.9rem}
nav a{margin-right:1rem}
`;

function layout(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>${css}</style></head><body>
<nav><a href="/">Inbox</a><a href="/new">Add expense</a><a href="/export.csv">Export CSV</a><a href="/logout">Log out</a></nav>
<h1>${esc(title)}</h1>${body}</body></html>`;
}

function loginPage(error = "") {
  return layout("Log in", `
${error ? `<p style="color:#b00">${esc(error)}</p>` : ""}
<form method="post" action="/login">
<input type="password" name="password" placeholder="Password" required>
<button>Log in</button></form>`);
}

function inboxPage(query) {
  const data = loadData();
  const filter = query.get("status") || "";
  let rows = [...data.expenses].reverse();
  if (filter) rows = rows.filter(e => e.status === filter);
  const total = rows.reduce((s, e) => s + e.amount, 0);
  const pending = data.expenses.filter(e => e.status === "needs_review").length;
  const body = `
<p class="muted">${pending} waiting for review · ${data.expenses.length} total ·
<a href="/?status=needs_review">Needs review</a> · <a href="/?status=approved">Approved</a> · <a href="/">All</a></p>
<table><tr><th>Date</th><th>Merchant</th><th>Category</th><th>Amount</th><th>Status</th><th></th></tr>
${rows.map(e => `<tr class="${esc(e.status)}">
<td>${esc(e.date)}</td><td>${esc(e.merchant)}<div class="muted">${esc(e.note)}</div></td>
<td>${esc(e.category)}</td><td>${esc(e.currency)} ${e.amount.toFixed(2)}</td>
<td><span class="pill">${esc(e.status.replace("_", " "))}</span><div class="muted">via ${esc(e.source)}</div></td>
<td><a href="/edit/${e.id}">Review</a></td></tr>`).join("")}
</table>
<p><b>Total shown:</b> ${total.toFixed(2)}</p>
${rows.length === 0 ? `<p class="muted">Nothing here yet. Add one, or ask Claude to log a receipt once the connector is set up.</p>` : ""}`;
  return layout("Expense inbox", body);
}

function formFields(e = {}) {
  return `
<div class="grid">
<label>Merchant<input name="merchant" required value="${esc(e.merchant)}"></label>
<label>Date<input type="date" name="date" required value="${esc(e.date)}"></label>
<label>Amount<input type="number" step="0.01" min="0" name="amount" required value="${esc(e.amount)}"></label>
<label>Currency<input name="currency" maxlength="3" value="${esc(e.currency || "USD")}"></label>
<label>Category<select name="category">${CATEGORIES.map(c =>
  `<option ${c === e.category ? "selected" : ""}>${c}</option>`).join("")}</select></label>
<label>Status<select name="status">${STATUSES.map(s =>
  `<option value="${s}" ${s === e.status ? "selected" : ""}>${s.replace("_", " ")}</option>`).join("")}</select></label>
</div>
<label>Note<textarea name="note" rows="2">${esc(e.note)}</textarea></label>`;
}

function editPage(e, isNew = false) {
  return layout(isNew ? "Add expense" : `Review #${e.id}`, `
<form method="post" action="${isNew ? "/new" : "/edit/" + e.id}">
${formFields(e)}
<p><button>Save</button></p></form>
${isNew ? "" : `<form method="post" action="/delete/${e.id}" onsubmit="return confirm('Delete?')"><button style="background:#b00">Delete</button></form>`}`);
}

function csv(expenses) {
  const head = "id,date,merchant,category,amount,currency,status,source,note";
  const cell = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = expenses.map(e => [e.id, e.date, e.merchant, e.category, e.amount, e.currency, e.status, e.source, e.note].map(cell).join(","));
  return [head, ...lines].join("\n");
}

// ---------- MCP (Streamable HTTP, JSON responses) ----------
// Claude connects to POST /mcp/<MCP_SECRET>. No LLM is called here: Claude
// has already read the receipt and sends structured fields; we store them.
const MCP_SECRET = process.env.MCP_SECRET || "dev-mcp-secret-change-me";
const MCP_PROTOCOL = "2025-06-18";

const MCP_TOOLS = [
  {
    name: "add_expense",
    description: "Add an expense read from a receipt or described by the user. It is saved as 'needs_review' so a person can check it in the Expense Inbox before it is exported.",
    inputSchema: {
      type: "object",
      properties: {
        merchant: { type: "string", description: "Vendor or shop name" },
        amount: { type: "number", description: "Total amount, in the receipt's currency" },
        currency: { type: "string", description: "3-letter currency code, e.g. USD, INR. Default USD" },
        date: { type: "string", description: "Date of purchase, YYYY-MM-DD" },
        category: { type: "string", enum: CATEGORIES, description: "Expense category. Default Other" },
        note: { type: "string", description: "Short note, e.g. client or purpose" },
      },
      required: ["merchant", "amount", "date"],
    },
  },
  {
    name: "list_expenses",
    description: "List expenses in the Expense Inbox, optionally only those needing review or approved.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: STATUSES, description: "Filter by status. Omit for all." },
      },
    },
  },
];

function runMcpTool(name, args) {
  if (name === "add_expense") {
    const result = createExpense(args || {}, "claude");
    if (result.error) return { isError: true, content: [{ type: "text", text: `Not saved: ${result.error}` }] };
    const e = result.expense;
    return { content: [{ type: "text", text:
      `Saved expense #${e.id}: ${e.merchant}, ${e.currency} ${e.amount.toFixed(2)} on ${e.date} (${e.category}). Status: needs review.` }] };
  }
  if (name === "list_expenses") {
    let rows = loadData().expenses;
    if (args && args.status) rows = rows.filter(e => e.status === args.status);
    if (rows.length === 0) return { content: [{ type: "text", text: "No expenses found." }] };
    const lines = rows.map(e => `#${e.id} ${e.date} ${e.merchant} ${e.currency} ${e.amount.toFixed(2)} [${e.category}] ${e.status}`);
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
  return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
}

function handleMcpMessage(msg) {
  // Notifications (no id) get no response body
  if (msg.id === undefined) return null;
  const ok = result => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id: msg.id, error: { code, message } });

  switch (msg.method) {
    case "initialize":
      return ok({
        protocolVersion: MCP_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: "expense-inbox", version: "0.1.0" },
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: MCP_TOOLS });
    case "tools/call":
      if (!msg.params || !msg.params.name) return fail(-32602, "missing tool name");
      return ok(runMcpTool(msg.params.name, msg.params.arguments));
    default:
      return fail(-32601, `method not found: ${msg.method}`);
  }
}

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  try {
    // ---- MCP endpoint ----
    if (p === `/mcp/${MCP_SECRET}`) {
      if (req.method !== "POST") return send(res, 405, JSON.stringify({ error: "use POST" }), "application/json");
      let msg;
      try { msg = JSON.parse((await readBody(req)) || "null"); } catch { msg = null; }
      if (!msg || typeof msg !== "object") {
        return send(res, 400, JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }), "application/json");
      }
      const reply = handleMcpMessage(msg);
      if (reply === null) return send(res, 202, "");
      return send(res, 200, JSON.stringify(reply), "application/json");
    }

    // ---- API (for the MCP server later) ----
    if (p.startsWith("/api/")) {
      if (!apiAuthorized(req)) return send(res, 401, JSON.stringify({ error: "unauthorized" }), "application/json");
      if (req.method === "GET" && p === "/api/expenses") {
        return send(res, 200, JSON.stringify(loadData().expenses), "application/json");
      }
      if (req.method === "POST" && p === "/api/expenses") {
        const input = JSON.parse((await readBody(req)) || "{}");
        const result = createExpense(input, "claude");
        if (result.error) return send(res, 400, JSON.stringify(result), "application/json");
        return send(res, 201, JSON.stringify(result.expense), "application/json");
      }
      return send(res, 404, JSON.stringify({ error: "not found" }), "application/json");
    }

    // ---- Login ----
    if (p === "/login" && req.method === "GET") return send(res, 200, loginPage());
    if (p === "/login" && req.method === "POST") {
      const { password } = formData(await readBody(req));
      if (password !== APP_PASSWORD) return send(res, 401, loginPage("Wrong password"));
      return redirect(res, "/", { "Set-Cookie": `session=${sign("ok")}; HttpOnly; SameSite=Lax; Path=/` });
    }
    if (p === "/logout") return redirect(res, "/login", { "Set-Cookie": "session=; Max-Age=0; Path=/" });

    // Everything below needs a login
    if (!isLoggedIn(req)) return redirect(res, "/login");

    if (p === "/" && req.method === "GET") return send(res, 200, inboxPage(url.searchParams));

    if (p === "/new" && req.method === "GET") return send(res, 200, editPage({ date: new Date().toISOString().slice(0, 10), status: "needs_review" }, true));
    if (p === "/new" && req.method === "POST") {
      const f = formData(await readBody(req));
      const result = createExpense(f, "web");
      if (result.error) return send(res, 400, layout("Error", `<p>${esc(result.error)}</p><a href="/new">Back</a>`));
      return redirect(res, "/");
    }

    const editMatch = p.match(/^\/edit\/(\d+)$/);
    if (editMatch) {
      const id = Number(editMatch[1]);
      const data = loadData();
      const idx = data.expenses.findIndex(e => e.id === id);
      if (idx === -1) return send(res, 404, layout("Not found", "<p>No such expense.</p>"));
      if (req.method === "GET") return send(res, 200, editPage(data.expenses[idx]));
      if (req.method === "POST") {
        const f = formData(await readBody(req));
        const { errors, clean } = validate(f);
        if (errors.length) return send(res, 400, layout("Error", `<p>${esc(errors.join("; "))}</p>`));
        const status = STATUSES.includes(f.status) ? f.status : "needs_review";
        data.expenses[idx] = { ...data.expenses[idx], ...clean, status };
        saveData(data);
        return redirect(res, "/");
      }
    }

    const delMatch = p.match(/^\/delete\/(\d+)$/);
    if (delMatch && req.method === "POST") {
      const id = Number(delMatch[1]);
      const data = loadData();
      data.expenses = data.expenses.filter(e => e.id !== id);
      saveData(data);
      return redirect(res, "/");
    }

    if (p === "/export.csv") {
      const expenses = loadData().expenses.filter(e => e.status === "approved");
      return send(res, 200, csv(expenses), "text/csv; charset=utf-8", {
        "Content-Disposition": "attachment; filename=approved-expenses.csv",
      });
    }

    send(res, 404, layout("Not found", "<p>Page not found.</p>"));
  } catch (err) {
    console.error(err);
    send(res, 500, layout("Error", "<p>Something went wrong.</p>"));
  }
});

server.listen(PORT, () => {
  console.log(`Expense Inbox running on http://localhost:${PORT}`);
});
