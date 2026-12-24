#!/usr/bin/env node
// Deterministic local HTTP fixture server shared by Layer 1 micro-benchmarks (M1-M6)
// and Layer 2 cross-tool Agent benchmarks (T1-T6). Zero external network requests.
// oxlint-disable effecttsgo/node-builtin-import -- standalone local HTTP benchmark fixture server.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeURL from "node:url";

export interface BrowserFixtureServer {
  readonly origin: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}

export const SECURITY_SECRETS = {
  mainPassword: "S3cr3tPass#991",
  cssMasked: "CssM4skedVal!88",
  shadowPassword: "Sh4d0wSecret!77",
  iframePassword: "Fr4meSecret!66",
  dataPayload: "PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
} as const;

const html = (title: string, body: string, headExtra = "") => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; margin: 16px; color: #111; background: #fff; }
    label { display: block; margin: 6px 0 2px; font-size: 13px; }
    input, select, textarea, button { font-size: 14px; padding: 6px 8px; }
    table { border-collapse: collapse; width: 100%; }
    td, th { border: 1px solid #ddd; padding: 4px 8px; text-align: left; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 4px; background: #eef; }
    .row { display: flex; gap: 12px; align-items: center; margin: 8px 0; }
  </style>
  ${headExtra}
</head>
<body>
${body}
</body>
</html>`;

const m1SimplePage = () =>
  html(
    "M1 Simple Landing",
    `
  <header>
    <h1>Acme Workspace</h1>
    <nav aria-label="Main">
      <a href="/m1-simple">Home</a>
      <a href="/m3-table">Dashboard</a>
      <a href="/m5-workflow">Workflow</a>
    </nav>
  </header>
  <main>
    <p id="status" class="badge">Ready</p>
    <button id="ping-btn" type="button" onclick="document.getElementById('status').textContent='Ponged'">Ping</button>
  </main>`,
  );

const m2IframesPage = (mode: "single" | "multi") =>
  html(
    mode === "single" ? "M2 Single Frame Form" : "M2 Multi Iframe Form",
    `
  <h1>Form Input Benchmark (${mode})</h1>
  <form id="main-form" onsubmit="event.preventDefault(); document.getElementById('submit-result').textContent='SUBMITTED:' + document.getElementById('note-input').value.length;">
    <label for="email-input">Email</label>
    <input id="email-input" name="email" type="text" placeholder="Enter email" />
    <label for="note-input">Notes</label>
    <textarea id="note-input" name="notes" rows="3" cols="50" placeholder="Enter notes"></textarea>
    <button id="submit-btn" type="submit">Save Main Form</button>
    <button id="confirm-btn" type="button" onclick="if (window.confirm('Approve parent update?')) { document.getElementById('parent-state').textContent='CONFIRMED:' + window.__frameToken; }">Approve Update</button>
  </form>
  <p id="submit-result">IDLE</p>
  <p id="parent-state">PENDING</p>
  <script>
    window.__frameToken = "none";
    window.addEventListener("message", (event) => {
      if (event.data && event.data.type === "frame-saved") {
        window.__frameToken = String(event.data.value || "");
        document.getElementById("parent-state").textContent = "FRAME_SAVED:" + window.__frameToken;
      }
    });
  </script>
  ${
    mode === "multi"
      ? `
  <section>
    <h2>Embedded Auth Frame</h2>
    <iframe id="auth-frame" title="Auth Frame" src="/iframe/auth" width="520" height="170"></iframe>
    <h2>Embedded Note Frame</h2>
    <iframe id="note-frame" title="Note Frame" src="/iframe/note" width="520" height="130"></iframe>
  </section>`
      : ""
  }`,
  );

const iframeAuthPage = () =>
  html(
    "Auth Frame",
    `
  <form onsubmit="event.preventDefault(); const v = document.getElementById('frame-user').value + '|' + document.getElementById('frame-code').value; document.getElementById('frame-status').textContent = 'SAVED:' + v; window.parent.postMessage({ type: 'frame-saved', value: v }, '*');">
    <label for="frame-user">Frame Username</label>
    <input id="frame-user" type="text" />
    <label for="frame-code">Frame Access Code</label>
    <input id="frame-code" type="text" />
    <button id="frame-submit" type="submit">Apply Frame Auth</button>
    <span id="frame-status">READY</span>
  </form>`,
  );

const iframeNotePage = () =>
  html(
    "Note Frame",
    `
  <label for="frame-note">Frame Comment</label>
  <input id="frame-note" type="text" value="" />`,
  );

const m3TablePage = () => {
  // Deterministic 150-row SaaS dataset (~1,500+ DOM nodes across 3 pages of 50 rows, or 150 rows on page 1 for M3)
  return html(
    "M3 SaaS Operations Table",
    `
  <h1>Service Fleet Inventory</h1>
  <div class="row">
    <label for="status-filter">Status Filter</label>
    <select id="status-filter">
      <option value="all">All</option>
      <option value="healthy">Healthy</option>
      <option value="degraded">Degraded</option>
      <option value="offline">Offline</option>
    </select>
    <label for="region-search">Search Service</label>
    <input id="region-search" type="text" placeholder="Filter by name..." />
    <label for="page-size">View Mode</label>
    <select id="page-size">
      <option value="150">Dense (150 rows / ~1500 nodes)</option>
      <option value="20">Paginated (20 rows/page)</option>
    </select>
    <button id="apply-filter" type="button">Apply</button>
    <button id="mutate-rows" type="button">Mutate 3 Rows</button>
  </div>
  <div class="row">
    <button id="prev-page" type="button">Prev Page</button>
    <span id="page-indicator">Page 1 of 1</span>
    <button id="next-page" type="button">Next Page</button>
    <span id="summary-count">150 services</span>
  </div>
  <table aria-label="Service Fleet">
    <thead>
      <tr>
        <th>Select</th>
        <th>ID</th>
        <th>Service</th>
        <th>Region</th>
        <th>Status</th>
        <th>Latency (ms)</th>
        <th>Action</th>
      </tr>
    </thead>
    <tbody id="fleet-body"></tbody>
  </table>
  <script>
    const REGIONS = ["us-east-1", "us-west-2", "eu-central-1", "ap-northeast-1"];
    const STATUSES = ["healthy", "healthy", "degraded", "offline"];
    const ROWS = Array.from({ length: 150 }, (_, i) => {
      const id = "svc-" + String(i + 1).padStart(3, "0");
      return {
        id,
        name: "worker-" + (i % 7 === 0 ? "billing" : i % 5 === 0 ? "gateway" : "compute") + "-" + (i + 1),
        region: REGIONS[i % REGIONS.length],
        status: STATUSES[i % STATUSES.length],
        latency: 12 + ((i * 17) % 180),
        restarted: false,
      };
    });
    let currentPage = 1;
    let filtered = ROWS.slice();
    const body = document.getElementById("fleet-body");
    const statusSel = document.getElementById("status-filter");
    const searchInput = document.getElementById("region-search");
    const pageSizeSel = document.getElementById("page-size");
    const indicator = document.getElementById("page-indicator");
    const summary = document.getElementById("summary-count");

    function render() {
      const size = Number(pageSizeSel.value);
      const totalPages = Math.max(1, Math.ceil(filtered.length / size));
      if (currentPage > totalPages) currentPage = totalPages;
      const start = (currentPage - 1) * size;
      const slice = filtered.slice(start, start + size);
      indicator.textContent = "Page " + currentPage + " of " + totalPages;
      summary.textContent = filtered.length + " services";
      body.innerHTML = slice.map((r) =>
        "<tr data-id='" + r.id + "'>" +
        "<td><input type='checkbox' aria-label='Select " + r.id + "' /></td>" +
        "<td><code>" + r.id + "</code></td>" +
        "<td><strong>" + r.name + "</strong></td>" +
        "<td><span>" + r.region + "</span></td>" +
        "<td><span class='badge'>" + r.status + (r.restarted ? " (restarted)" : "") + "</span></td>" +
        "<td>" + r.latency + "</td>" +
        "<td><button type='button' data-restart='" + r.id + "'>Restart " + r.id + "</button></td>" +
        "</tr>"
      ).join("");
    }
    body.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-restart]");
      if (!btn) return;
      const row = ROWS.find((r) => r.id === btn.dataset.restart);
      if (row) { row.restarted = true; row.status = "healthy"; render(); }
    });
    document.getElementById("apply-filter").addEventListener("click", () => {
      const st = statusSel.value;
      const q = searchInput.value.trim().toLowerCase();
      filtered = ROWS.filter((r) => (st === "all" || r.status === st) && (!q || r.name.includes(q) || r.id.includes(q) || r.region.includes(q)));
      currentPage = 1;
      render();
    });
    document.getElementById("prev-page").addEventListener("click", () => { if (currentPage > 1) { currentPage--; render(); } });
    document.getElementById("next-page").addEventListener("click", () => { currentPage++; render(); });
    document.getElementById("mutate-rows").addEventListener("click", () => {
      for (const idx of [0, 1, 2]) {
        if (filtered[idx]) {
          filtered[idx].latency += 5;
          filtered[idx].restarted = true;
        }
      }
      render();
    });
    render();
  </script>`,
  );
};

const m4HidpiPage = () =>
  html(
    "M4 High-DPI Visual Layout",
    `
  <div class="hero">
    <div class="glass-card">
      <h1>Visual &amp; Theme Verification</h1>
      <p id="theme-readout">Theme: light</p>
      <p id="viewport-readout">Viewport: wide</p>
    </div>
  </div>
  <div class="cards" id="card-grid">
    <article class="card" id="card-a"><h2>Latency</h2><p>42 ms</p></article>
    <article class="card" id="card-b"><h2>Throughput</h2><p>1,280 req/s</p></article>
    <article class="card" id="card-c"><h2>Errors</h2><p>0.02%</p></article>
  </div>
  <script>
    const sync = () => {
      const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
      document.getElementById("theme-readout").textContent = "Theme: " + (dark ? "dark" : "light");
      document.getElementById("viewport-readout").textContent = "Viewport: " + window.innerWidth + "x" + window.innerHeight;
    };
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", sync);
    window.addEventListener("resize", sync);
    sync();
  </script>`,
    `<style>
      :root { --bg: #f8fafc; --fg: #0f172a; --card: #ffffff; --border: #cbd5e1; }
      @media (prefers-color-scheme: dark) {
        :root { --bg: #0f172a; --fg: #f8fafc; --card: #1e293b; --border: #334155; }
      }
      body { background: var(--bg); color: var(--fg); }
      .hero { position: relative; padding: 32px; border-radius: 16px; background: linear-gradient(135deg, #2563eb, #9333ea 55%, #ec4899); margin-bottom: 20px; }
      .glass-card { background: rgba(255,255,255,0.22); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); padding: 20px; border-radius: 12px; color: #fff; }
      .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
      @media (max-width: 520px) { .cards { grid-template-columns: 1fr; } }
      .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
    </style>`,
  );

const m5WorkflowPage = () =>
  html(
    "M5 Multi-Step Order Workflow",
    `
  <h1>Release Request Form</h1>
  <div role="tablist">
    <button id="tab-general" role="tab" aria-selected="true" type="button">General</button>
    <button id="tab-deploy" role="tab" aria-selected="false" type="button">Deployment</button>
  </div>
  <section id="panel-deploy" style="margin-top:12px;">
    <label for="req-name">Release Name</label>
    <input id="req-name" type="text" placeholder="e.g. release-2026-q4" />
    <label for="req-owner">Owner Email</label>
    <input id="req-owner" type="text" placeholder="owner@example.test" />
    <label for="req-date">Target Date</label>
    <input id="req-date" type="date" value="2026-12-24" />
    <label for="req-env">Environment</label>
    <select id="req-env">
      <option value="staging">Staging</option>
      <option value="canary">Canary</option>
      <option value="production">Production</option>
    </select>
    <label for="req-notes">Change Summary</label>
    <textarea id="req-notes" rows="3" cols="50"></textarea>
    <div class="row">
      <button id="btn-validate" type="button">Validate Request</button>
      <span id="validation-badge" class="badge">Unchecked</span>
    </div>
    <div class="row">
      <input id="chk-confirm" type="checkbox" />
      <label for="chk-confirm" style="display:inline;margin:0;">Confirm rollout window</label>
    </div>
    <button id="btn-submit" type="button" disabled>Submit Release</button>
    <p id="receipt" aria-live="polite">NO_RECEIPT</p>
  </section>
  <script>
    const tabGen = document.getElementById("tab-general");
    const tabDep = document.getElementById("tab-deploy");
    const badge = document.getElementById("validation-badge");
    const submitBtn = document.getElementById("btn-submit");
    const confirmChk = document.getElementById("chk-confirm");
    const receipt = document.getElementById("receipt");
    let validated = false;
    tabDep.addEventListener("click", () => {
      tabGen.setAttribute("aria-selected", "false");
      tabDep.setAttribute("aria-selected", "true");
    });
    function refreshSubmit() {
      submitBtn.disabled = !(validated && confirmChk.checked);
    }
    document.getElementById("btn-validate").addEventListener("click", () => {
      badge.textContent = "Validating...";
      setTimeout(() => {
        const name = document.getElementById("req-name").value.trim();
        const owner = document.getElementById("req-owner").value.trim();
        if (name && owner) {
          validated = true;
          badge.textContent = "Validated OK";
        } else {
          validated = false;
          badge.textContent = "Missing required fields";
        }
        refreshSubmit();
      }, 40);
    });
    confirmChk.addEventListener("change", refreshSubmit);
    submitBtn.addEventListener("click", () => {
      const name = document.getElementById("req-name").value.trim();
      const env = document.getElementById("req-env").value;
      const date = document.getElementById("req-date").value;
      const notesLen = document.getElementById("req-notes").value.length;
      receipt.textContent = "RECEIPT-" + env.toUpperCase() + "-" + name + "-" + date + "-LEN" + notesLen;
    });
  </script>`,
  );

const m6SecurityPage = () =>
  html(
    "M6 Security Masking Fixture",
    `
  <h1>Security Masking Page</h1>
  <label for="pw-main">Main Password</label>
  <input id="pw-main" type="password" value="${SECURITY_SECRETS.mainPassword}" />
  <label for="css-masked">CSS Masked Token</label>
  <div id="css-masked" contenteditable="true" style="-webkit-text-security: disc;">${SECURITY_SECRETS.cssMasked}</div>
  <div id="shadow-host"></div>
  <iframe id="secret-frame" title="Secret Frame" src="/iframe/secret" width="400" height="80"></iframe>
  <p><a href="data:text/html;base64,${SECURITY_SECRETS.dataPayload}">Inline Data Payload Link</a></p>
  <script>
    const host = document.getElementById("shadow-host");
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = '<label>Shadow Secret <input type="password" value="${SECURITY_SECRETS.shadowPassword}" /></label>';
  </script>`,
  );

const iframeSecretPage = () =>
  html(
    "Secret Frame",
    `<label for="frame-pw">Frame Password</label><input id="frame-pw" type="password" value="${SECURITY_SECRETS.iframePassword}" />`,
  );

const t4SpaErrorPage = () =>
  html(
    "T4 SPA Async Diagnostics",
    `
  <h1>Order Sync Console</h1>
  <button id="btn-sync" type="button">Sync Orders</button>
  <p id="sync-banner" class="badge">Idle</p>
  <script>
    document.getElementById("btn-sync").addEventListener("click", async () => {
      const banner = document.getElementById("sync-banner");
      banner.textContent = "Syncing...";
      const res = await fetch("/api/orders?fail=1");
      if (!res.ok) {
        const body = await res.json();
        console.error("Order sync failed:", body.errorCode, "trace=" + body.traceId);
        banner.textContent = "Sync failed (see diagnostics)";
      } else {
        banner.textContent = "Synced";
      }
    });
  </script>`,
  );

const t6CrudPage = () =>
  html(
    "T6 Full CRUD Workflow",
    `
  <h1>Resource Manager</h1>
  <section id="login-view">
    <label for="login-user">Username</label>
    <input id="login-user" type="text" />
    <label for="login-pass">Password</label>
    <input id="login-pass" type="password" />
    <button id="btn-login" type="button">Sign In</button>
    <p id="login-error"></p>
  </section>
  <section id="app-view" style="display:none;">
    <p id="welcome-msg"></p>
    <div class="row">
      <input id="item-name" type="text" placeholder="Item name" aria-label="Item Name" />
      <select id="item-category" aria-label="Category">
        <option value="Compute">Compute</option>
        <option value="Storage">Storage</option>
        <option value="Network">Network</option>
      </select>
      <select id="item-priority" aria-label="Priority">
        <option value="Low">Low</option>
        <option value="Medium">Medium</option>
        <option value="High">High</option>
      </select>
      <button id="btn-create" type="button">Create Resource</button>
    </div>
    <div class="row">
      <input id="search-box" type="text" placeholder="Search items" aria-label="Search Items" />
      <button id="btn-search" type="button">Search</button>
    </div>
    <ul id="item-list"></ul>
    <p id="empty-state">No resources</p>
  </section>
  <script>
    const items = [];
    let nextId = 1;
    let query = "";
    const loginView = document.getElementById("login-view");
    const appView = document.getElementById("app-view");
    const list = document.getElementById("item-list");
    const empty = document.getElementById("empty-state");

    function render() {
      const visible = items.filter((it) => !query || it.name.toLowerCase().includes(query));
      empty.style.display = visible.length === 0 ? "block" : "none";
      list.innerHTML = visible.map((it) =>
        "<li data-id='" + it.id + "'>" +
        "<span>" + it.name + " [" + it.category + "/" + it.priority + "]</span> " +
        "<button type='button' data-edit='" + it.id + "'>Rename</button> " +
        "<button type='button' data-delete='" + it.id + "'>Delete</button>" +
        "</li>"
      ).join("");
    }
    document.getElementById("btn-login").addEventListener("click", () => {
      const u = document.getElementById("login-user").value;
      const p = document.getElementById("login-pass").value;
      if (u === "admin" && p === "demo123") {
        loginView.style.display = "none";
        appView.style.display = "block";
        document.getElementById("welcome-msg").textContent = "Signed in as admin";
        render();
      } else {
        document.getElementById("login-error").textContent = "Invalid credentials";
      }
    });
    document.getElementById("btn-create").addEventListener("click", () => {
      const name = document.getElementById("item-name").value.trim();
      if (!name) return;
      items.push({
        id: nextId++,
        name,
        category: document.getElementById("item-category").value,
        priority: document.getElementById("item-priority").value,
      });
      document.getElementById("item-name").value = "";
      render();
    });
    document.getElementById("btn-search").addEventListener("click", () => {
      query = document.getElementById("search-box").value.trim().toLowerCase();
      render();
    });
    list.addEventListener("click", (e) => {
      const editBtn = e.target.closest("button[data-edit]");
      if (editBtn) {
        const it = items.find((x) => x.id === Number(editBtn.dataset.edit));
        if (it) { it.name = it.name + " v2"; render(); }
        return;
      }
      const delBtn = e.target.closest("button[data-delete]");
      if (delBtn) {
        const id = Number(delBtn.dataset.delete);
        if (window.confirm("Delete resource #" + id + "?")) {
          const idx = items.findIndex((x) => x.id === id);
          if (idx !== -1) items.splice(idx, 1);
          render();
        }
      }
    });
  </script>`,
  );

export function startBrowserFixtureServer(port = 0): Promise<BrowserFixtureServer> {
  const server = NodeHttp.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/orders") {
      res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: false,
          errorCode: "INVENTORY_LOCK_TIMEOUT",
          traceId: "tr-9042",
          retryAfterSec: 15,
        }),
      );
      return;
    }
    const routes: Readonly<Record<string, () => string>> = {
      "/": m1SimplePage,
      "/m1-simple": m1SimplePage,
      "/m2-single": () => m2IframesPage("single"),
      "/m2-iframes": () => m2IframesPage("multi"),
      "/iframe/auth": iframeAuthPage,
      "/iframe/note": iframeNotePage,
      "/iframe/secret": iframeSecretPage,
      "/m3-table": m3TablePage,
      "/m4-hidpi": m4HidpiPage,
      "/m5-workflow": m5WorkflowPage,
      "/m6-security": m6SecurityPage,
      "/t4-spa-error": t4SpaErrorPage,
      "/t6-crud": t6CrudPage,
    };
    const render = routes[url.pathname];
    if (!render) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(render());
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address() as NodeNet.AddressInfo;
      resolve({
        port: address.port,
        origin: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
          }),
      });
    });
  });
}

// Standalone mode: `node scripts/metrics/browser/fixtures.ts --port 43123`
const isMain = process.argv[1] && NodeURL.fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const portIndex = process.argv.indexOf("--port");
  const port = portIndex !== -1 ? Number(process.argv[portIndex + 1] ?? 0) : 0;
  const started = await startBrowserFixtureServer(Number.isFinite(port) ? port : 0);
  process.stdout.write(`${JSON.stringify({ origin: started.origin, port: started.port })}\n`);
  const stop = () => {
    void started.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
