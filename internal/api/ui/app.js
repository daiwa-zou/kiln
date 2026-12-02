"use strict";
const $ = (id) => document.getElementById(id);
const state = {
  workspace: null, benches: [], pages: [], slugs: new Set(), view: "overview",
  // runs is the last feed the top bar read: it drives the run pill, the run
  // popover, and -- through the ordered list of distinct refs below -- how far
  // behind its sources each page has fallen.
  runs: [], runUnits: [], refs: [],
  // pagesLoaded is false while a bench's pages are still on their way: until
  // then an empty run feed cannot be told apart from a bench built outside the
  // queue, so the pill says nothing. runsUnavailable is a feed that cannot be
  // read -- a read-only deployment has no run routes -- where the pill has
  // nothing true to say. runsFor is the bench state.runs was read for.
  pagesLoaded: false, runsUnavailable: false, runsFor: null,
};

const TOKEN_KEY = "kiln.token";
// WORKSPACE_KEY remembers the open bench by its *id*. Slugs are unique only
// within an org, and a user can belong to several orgs that each own a "docs":
// routing by slug would silently pick one of them. Every API URL the UI builds
// from state.workspace is therefore an id, which names exactly one bench.
const WORKSPACE_KEY = "kiln.workspace";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// currentBench is the list entry for the open bench (state.workspace is its id).
const currentBench = () => state.benches.find((b) => b.id === state.workspace);
// benchRef is the readable, unambiguous name of a bench: org/slug.
const benchRef = (b) => (b.org ? `${b.org}/${b.slug}` : b.slug);
// benchLabel is what the switcher shows. Names are free text and slugs repeat
// across orgs, so a bench that shares its slug with another visible one is
// shown with its org, which is the only thing telling the two apart.
const benchLabel = (b) =>
  state.benches.filter((o) => o.slug === b.slug).length > 1
    ? `${b.name} · ${benchRef(b)}`
    : b.name;

// pickInitialBench chooses the bench to open on load. A stored id wins. A
// stored value that is not an id is a slug from before benches were routed by
// id: it migrates only when exactly one bench has that slug, because guessing
// between two is the bug this exists to prevent. Anything else falls back to
// the first bench that actually has pages, rather than the first alphabetically:
// landing on an empty bench shows the first-run screen and its dead controls to
// someone whose instance is fully built, which reads as "my wiki is gone".
function pickInitialBench(benches, stored) {
  if (stored) {
    if (UUID_RE.test(stored)) {
      const hit = benches.find((b) => b.id === stored);
      if (hit) return hit.id;
    } else {
      const hits = benches.filter((b) => b.slug === stored);
      if (hits.length === 1) return hits[0].id;
    }
  }
  return (benches.find((b) => b.pageCount > 0) ?? benches[0]).id;
}

// Conditional-request cache: the server ETags most reads off the wiki
// revision, which only moves on import, so a 304 saves the whole body.
// Cached payloads are frozen because 304s hand back the same reference.
const etagCache = new Map();

// nav is the navigation token: each route change increments it, and any
// in-flight view render checks it before touching the DOM. Without this a
// slow fetch could overwrite a newer view.
let nav = 0;

// viewCleanups holds teardown for whatever the current view created --
// observers, timers, document-level listeners. beginView drains it before a
// new view renders, so a stale scrollspy or hover timer can never touch the
// next view's DOM. Any view that registers one MUST use onViewCleanup.
let viewCleanups = [];
const onViewCleanup = (fn) => viewCleanups.push(fn);
const runViewCleanups = () => {
  for (const fn of viewCleanups) { try { fn(); } catch { /* teardown is best effort */ } }
  viewCleanups = [];
};

// Motion is opt-out: --dur drives the CSS; this drives JS scroll behavior.
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)");
// The width below which Reviews shows the list or the detail, never both.
// Mirrors the 860px breakpoint in style.css.
const NARROW = matchMedia("(max-width: 860px)");
// The phone breakpoint (760px in style.css), where the run pill has room for a
// few words and takes a shorter label.
const PHONE = matchMedia("(max-width: 760px)");
const scrollBehavior = () => (REDUCED.matches ? "auto" : "smooth");

// localStorage that survives private-mode Safari, where setItem throws.
const lsGet = (key, fallback) => {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v ?? fallback;
  } catch { return fallback; }
};
const lsSet = (key, val) => {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* private mode */ }
};

// byTitle is THE page ordering: the tree and the prev/next pager must agree.
const byTitle = (a, b) => (a.title || a.slug).localeCompare(b.title || b.slug);

// titleOf names a page by its title, which is what a reader knows it as; the
// slug is plumbing. The map is rebuilt only when state.pages is replaced, so a
// page full of wikilinks costs one pass over the corpus, not one per link.
let titleMap = new Map(), titleMapFor = null;
function titleOf(slug) {
  if (titleMapFor !== state.pages) {
    titleMap = new Map(state.pages.map((p) => [p.slug, p.title]));
    titleMapFor = state.pages;
  }
  return titleMap.get(slug) || "";
}

// lastWritten is when this bench's pages were last written: the newest of
// their frontmatter dates, which is a day rather than a moment, or null when
// no page carries one. Only the date is kept: frontmatter is model-written,
// and whatever trails a date there is not something the pill should repeat.
function lastWritten() {
  let max = null;
  for (const p of state.pages) {
    const d = typeof p.updated === "string" ? p.updated.slice(0, 10) : "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || isNaN(new Date(`${d}T00:00:00`))) continue;
    if (!max || d > max) max = d;
  }
  return max;
}

// pagesNoRuns is a bench whose pages were written outside the queue -- by
// `kiln build` from the CLI, say -- so it has a wiki and no run history.
// "No builds yet" beside pages written months ago would be false.
const pagesNoRuns = () => state.pages.length > 0 && !state.runs.length;

// ---- freshness --------------------------------------------------------------
// A page records the source revision it was written from (built_at_ref, on the
// page summary). The bench's own position is the ref of its newest run. The
// distance between the two is how far the page has fallen behind, counted in
// BUILDS rather than commits: builds are what the run feed actually knows, and
// a number invented from timestamps would be worse than an honest coarse one.
//
// Every state carries a word as well as a colour -- the reader's chip says
// "Fired · current with sources", not just an ember dot.
const FRESH_UNKNOWN = { key: "unknown", word: "Freshness unknown", why: "" };

function freshnessOf(page) {
  const ref = page?.builtAtRef;
  if (!ref || !state.refs.length) return FRESH_UNKNOWN;
  const behind = state.refs.indexOf(ref);
  if (behind === 0) return { key: "fired", word: "Fired", why: "current with sources" };
  // A ref this feed has never seen is older than the ten runs we asked for.
  if (behind < 0) {
    return { key: "stale", word: "Stale",
             why: page.updated
               ? `written ${relTime(page.updated)}, before the recent builds`
               : "written before the recent builds" };
  }
  return { key: "cooling", word: "Cooling",
           why: `${behind} build${behind === 1 ? "" : "s"} behind` };
}

// freshDot is the 5px mark the tree, the index and the overview all use. The
// title carries the word, so the colour never stands alone.
function freshDot(page, size = "") {
  const f = freshnessOf(page);
  const label = f.why ? `${f.word} — ${f.why}` : f.word;
  return `<span class="dot f-${f.key}${size}" title="${esc(label)}" aria-hidden="true"></span>`;
}

// typeDot colours by page type instead: the graph, the palette and the graph
// rail all name a type the same way.
const typeDot = (type, size = " dot-6") =>
  `<span class="dot${size} t-${esc(type || "concept")}" aria-hidden="true"></span>`;

// relTime renders a date as distance ("3 days ago"); the absolute value rides
// in datetime/title so precision is a hover away.
//
// Distance is counted in calendar days, not in elapsed milliseconds, because
// "today" and "yesterday" are calendar words: whether a page was written this
// morning is a question about the date, not about how many hours have passed.
// Rounding elapsed time answered the second question and got the first wrong --
// eighteen hours is nearer a day than nothing, so every page flipped to
// "yesterday" around noon on the day it was written. A timestamp late last
// night had the mirror bug, reading "today" until the small hours.
//
// A bare YYYY-MM-DD is parsed as local midnight rather than left to the
// built-in rule, which reads it as *UTC* midnight and dates every page a day
// early for readers west of UTC. Timestamps that carry a time and a zone are
// left to Date, which parses them correctly.
function relTime(iso) {
  const dateOnly = typeof iso === "string" && /^\d{4}-\d{2}-\d{2}$/.test(iso.trim());
  const d = dateOnly ? new Date(`${iso.trim()}T00:00:00`) : new Date(iso);
  if (isNaN(d)) return String(iso ?? "");
  // A timestamp carries a clock, and "today" throws it away: a build five
  // minutes ago and one from this morning read identically, which is exactly
  // the distinction someone watching a build wants. Under a day, answer in the
  // unit being asked about. Floor rather than round on the way out of each
  // unit, so the last second of an hour is "59 minutes ago" and never the "60
  // minutes ago" that should have been the next branch.
  //
  // Date-only values keep the calendar reckoning below: they have no clock to
  // report, and inventing midnight for them would age a page written this
  // morning by however long the reader has been awake.
  if (!dateOnly) {
    const secs = Math.floor((Date.now() - d.getTime()) / 1000);
    if (secs >= 0 && secs < 45) return "just now";
    if (secs >= 0 && secs < 3600) {
      const m = Math.max(1, Math.floor(secs / 60));
      return `${m} minute${m === 1 ? "" : "s"} ago`;
    }
    if (secs >= 0 && secs < 86400) {
      const h = Math.floor(secs / 3600);
      return `${h} hour${h === 1 ? "" : "s"} ago`;
    }
  }
  const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  // Rounding absorbs the 23- and 25-hour days daylight saving puts between
  // two midnights; the quotient is otherwise a whole number already.
  const days = Math.round((midnight(new Date()) - midnight(d)) / 86400000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 30) return `${days} days ago`;
  if (days < 365) { const m = Math.round(days / 30); return `${m} month${m === 1 ? "" : "s"} ago`; }
  const y = Math.round(days / 365);
  return `${y} year${y === 1 ? "" : "s"} ago`;
}
const timeTag = (iso, prefix = "") => iso
  ? `<time datetime="${esc(iso)}" title="${esc(iso)}">${esc(prefix + relTime(iso))}</time>`
  : "";

// toast shows transient feedback bottom-corner. Successes toast; errors stay
// inline next to the control they correct. textContent only -- messages may
// carry server text.
function toast(msg, opts = {}) {
  const box = $("toasts");
  while (box.children.length >= 2) box.firstChild.remove();

  const el = document.createElement("div");
  el.className = "toast";
  const text = document.createElement("span");
  text.textContent = msg;
  el.append(text);

  const dismiss = () => el.remove();
  if (opts.action) {
    const act = document.createElement("button");
    act.className = "toast-act";
    act.textContent = opts.action;
    act.addEventListener("click", () => { dismiss(); opts.onAction?.(); });
    el.append(act);
  }
  const x = document.createElement("button");
  x.className = "toast-x";
  x.setAttribute("aria-label", "Dismiss");
  x.textContent = "×";
  x.addEventListener("click", dismiss);
  el.append(x);

  box.append(el);
  if (!opts.sticky) setTimeout(dismiss, 6000);
  return { dismiss };
}

// openOverlay shows a modal element with the full dialog contract: focus
// capture and restoration, Escape, Tab trapped inside, backdrop click.
function openOverlay(el, onClose) {
  const before = document.activeElement;
  el.hidden = false;

  const focusables = () => [...el.querySelectorAll(
    "input, button, [href], select, textarea, [tabindex]:not([tabindex='-1'])")];
  focusables()[0]?.focus();

  const close = () => {
    el.hidden = true;
    el.removeEventListener("keydown", onKey);
    el.removeEventListener("mousedown", onBackdrop);
    before?.focus?.();
    onClose?.();
  };
  const onKey = (e) => {
    if (e.key === "Escape") { e.stopPropagation(); close(); return; }
    if (e.key !== "Tab") return;
    const f = focusables();
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  const onBackdrop = (e) => { if (e.target === el) close(); };
  el.addEventListener("keydown", onKey);
  el.addEventListener("mousedown", onBackdrop);
  return close;
}

// ---- what a view is for -----------------------------------------------------
// Every view used to open with a paragraph explaining itself. That paragraph is
// read once and then becomes furniture: it sits above the content the reader
// came for, on every visit, forever. The explanations are worth keeping -- this
// tool has concepts a first-time reader genuinely needs -- so they move behind a
// "?" beside the title, where someone who wants them can ask and everyone else
// gets their content at the top of the page.
//
// Keyed by view, so a view names its help rather than carrying the prose.
const VIEW_HELP = {
  ingest: {
    title: "Ingest",
    body: `<p>What this bench reads, and when it last read it. A repository, web
      pages, and uploaded documents all fire into one wiki, so pages can link
      across the boundary rather than forming separate wikis.</p>
      <p>Each ingest regenerates only the pages whose sources changed — an
      unchanged bench costs nothing. Runs execute one at a time per bench.</p>
      <p>Each uploaded document shows one of three states: <em>read</em> (and
      how many pages it produced), <em>waiting</em> for the next ingest, or
      <em>not read</em>, with the reason on its row. Paused documents are left
      out.</p>
      <p>Pausing a source skips it on the next ingest without touching the pages
      it already produced.</p>`,
  },
  reviews: {
    title: "Reviews",
    body: `<p>Decisions a build could not make on its own: a contradiction
      between sources, an assertion it could not corroborate, or a page whose
      source has disappeared.</p>
      <p>Resolving one records your answer. An approved deletion is applied by
      the next build — nothing is destroyed until you say so.</p>
      <p>A question about the material can be handed back to a worker, which
      re-reads the sources and attaches what it finds. You still make the
      call.</p>
      <p>The <em>Gaps</em> queue is the same idea one step earlier: pages that
      existing content links to but that have never been written — the wiki's
      own account of what it knows it is missing. Asking for one files it here
      as a question, so the next build plans the page. It is also what lets an
      agent tell <em>"the wiki says nothing about X"</em> from <em>"the wiki has
      not covered X yet"</em>.</p>`,
  },
  graph: {
    title: "Graph",
    body: `<p>Pages as nodes, wikilinks as edges. Clusters are subjects that
      reference each other; an isolated node is a page nothing links to,
      which is usually worth a look.</p>`,
  },
  steering: {
    title: "Steering",
    body: `<p>Standing instructions handed to the agent on every build: what this
      bench is for, what to emphasize, what to leave alone.</p>
      <p>Edits apply to future builds. Existing pages incorporate them when
      their sources next change, or on a forced rebuild — steering shapes pages
      as they are written rather than rewriting what is already there.</p>`,
  },
  mcp: {
    title: "Agent access (MCP)",
    body: `<p>MCP is how an agent reads this bench: it asks the compiled wiki
      instead of re-reading your sources every time, which is faster and far
      cheaper than handing it the raw material.</p>
      <p>The agent reads over the HTTP API, so it needs no database credentials
      and works against this instance from anywhere it can reach it. A key
      carries the read scope only and sees exactly the benches you do.</p>
      <p>There are two ways in: this server's own <span class="mono">/mcp</span>
      endpoint, and the <span class="mono">kiln mcp</span> subprocess. Which one
      an agent can use is not a preference — a connector added in the Claude
      apps is dialled by Anthropic's servers, so it needs a public https address,
      while an agent on your machine reaches whatever you can.</p>
      <p>Keys are shown once. kiln stores a hash, not the key, so a lost one is
      replaced rather than recovered.</p>`,
  },
  bench: {
    title: "Bench configuration",
    body: `<p>What this bench is, and what can be done to it as a whole.</p>
      <p>The slug is what URLs and agents call it, and it is what deleting asks
      you to type back — a name you have to read off the page is a name you
      cannot supply by reflex.</p>
      <p>Deleting is immediate and total: every page, run, review, connector and
      uploaded document goes with it. It is not the same as approving a deletion
      review, which only tells the next build to drop some pages.</p>`,
  },
  members: {
    title: "Members",
    body: `<p>Who can reach this bench and what they may do. Viewers can read,
      members can edit content, and owners manage connectors, credentials, and
      membership.</p>
      <p>The last owner cannot be removed — a bench nobody can administer is a
      bench nobody can fix.</p>`,
  },
};

// openHelp shows one view's explanation in the shared modal.
function openHelp(key) {
  const help = VIEW_HELP[key];
  if (!help) return;
  $("help-title").textContent = help.title;
  $("help-body").innerHTML = help.body;
  const close = openOverlay($("help"), () => { $("help-body").innerHTML = ""; });
  $("help-x").onclick = close;
}

// viewHead renders a view's title with its "?" beside it. Views with nothing to
// explain pass no key and get a bare heading.
const viewHead = (title, key) => `
  <div class="view-head">
    <h1>${esc(title)}</h1>
    ${VIEW_HELP[key] ? `<button class="help-btn" data-help="${esc(key)}"
      aria-label="What is this page for?" title="What is this page for?">?</button>` : ""}
  </div>`;

// fuzzy is the one matcher behind both the palette and the tree filter:
// case-insensitive subsequence with bonuses for word starts and runs.
function fuzzy(q, text) {
  const needle = q.toLowerCase(), hay = text.toLowerCase();
  let score = 0, hi = 0, idx = [], prev = -2;
  for (let i = 0; i < needle.length; i++) {
    hi = hay.indexOf(needle[i], hi);
    if (hi === -1) return null;
    score += 1;
    if (hi === 0 || " -_/".includes(hay[hi - 1])) score += 3; // word start
    if (hi === prev + 1) score += 2;                          // consecutive run
    idx.push(hi);
    prev = hi;
    hi += 1;
  }
  // A subsequence spread thinly across a long title is not a match anyone
  // meant: "policy" found S-e-r-v-i-c-e-O-n-e-(-h-y-p-o-t-h-e-t-i-c-a-l...
  // one letter at a time and ranked it above the pages that actually say
  // "policy". Requiring the letters to land near each other keeps the useful
  // loose matches -- initials like "cai" for "Course AI Policy", a typo, a
  // dropped word -- and drops the ones that only look like matches to a
  // machine reading left to right.
  const span = idx[idx.length - 1] - idx[0] + 1;
  if (span > Math.max(needle.length * 3, needle.length + 6)) return null;
  score -= Math.floor(idx[idx.length - 1] / 8); // earlier matches rank higher
  return { score, idx };
}

// fuzzyHi rebuilds the text with matched runs in <mark>. Indices are computed
// on the raw string; escaping happens per run, so they never desynchronize.
function fuzzyHi(text, idx) {
  const hit = new Set(idx);
  let out = "", run = "", inMark = false;
  const flush = () => { out += inMark ? `<mark>${esc(run)}</mark>` : esc(run); run = ""; };
  for (let i = 0; i < text.length; i++) {
    if (hit.has(i) !== inMark) { flush(); inMark = hit.has(i); }
    run += text[i];
  }
  flush();
  return out;
}

// matchPages scores the whole corpus. Results are wrapper objects -- cached
// page objects are frozen and must never be annotated.
function matchPages(q) {
  const out = [];
  for (const p of state.pages) {
    const fields = [["title", p.title || ""], ["slug", p.slug], ["tags", (p.tags || []).join(" ")]];
    let best = null;
    for (const [field, text] of fields) {
      if (!text) continue;
      const m = fuzzy(q, text);
      if (m && (!best || m.score > best.score)) best = { p, field, text, ...m };
    }
    if (best) out.push(best);
  }
  return out.sort((a, b) => b.score - a.score);
}

// csrfToken reads the double-submit cookie a GitHub session sets. Its
// presence is also the "signed in with a session" signal, since the session
// cookie itself is HttpOnly.
const csrfToken = () =>
  document.cookie.split("; ").find((c) => c.startsWith("kiln_csrf="))?.slice(10) || "";

const api = async (path, opts = {}) => {
  const method = opts.method || "GET";
  const headers = {};
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) headers["Authorization"] = `Bearer ${token}`;
  // Cookie-authenticated mutations must echo the CSRF cookie in a header;
  // harmless to send alongside a bearer token, which ignores it.
  if (method !== "GET" && csrfToken()) headers["X-CSRF-Token"] = csrfToken();

  let body;
  if (opts.body instanceof FormData) {
    // Multipart uploads: the browser sets Content-Type with its boundary. The
    // custom header is what a cross-site form cannot add without a CORS
    // preflight; a server with auth disabled requires it on uploads.
    headers["X-Requested-With"] = "kiln-ui";
    body = opts.body;
  } else if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  } else if (method === "POST") {
    // A body-less POST (restore, review research) still declares JSON: a
    // server with auth disabled refuses any POST that a cross-site form could
    // have sent without a preflight, and an absent type looks like one.
    headers["Content-Type"] = "application/json";
  }
  const cached = method === "GET" ? etagCache.get(path) : null;
  if (cached) headers["If-None-Match"] = cached.etag;

  // Search-as-you-type abandons a request per keystroke. An abort is a normal
  // outcome there, not a failure, so it is pre-marked handled: every existing
  // catch already skips handled errors, and none of them should paint a banner
  // because the user kept typing.
  let res;
  try {
    res = await fetch(`/api/v1${path}`, { method, headers, body, signal: opts.signal });
  } catch (err) {
    if (err?.name === "AbortError") {
      err.aborted = true;
      err.handled = true;
      throw err;
    }
    // Any other rejected fetch is a network-level failure: the server stopped,
    // the connection dropped, the laptop slept. The browser's own words for it
    // are "Load failed" in Safari and "Failed to fetch" in Chrome, and both
    // reach the reader verbatim -- beside a filename, "Load failed" reads as
    // the document having been rejected rather than as nothing having been
    // asked. Say which of the two it was.
    const wrapped = new Error("could not reach the server — check that kiln is still running", { cause: err });
    wrapped.offline = true;
    throw wrapped;
  }
  if (res.status === 304 && cached) return cached.data;
  if (res.status === 401) {
    showTokenForm(Boolean(token));
    const err = new Error("401 unauthorized");
    err.handled = true; // the form is already on screen; don't overwrite it
    throw err;
  }
  if (!res.ok) {
    // The server answers errors as {"error": ...}; surface that message
    // rather than a bare status line when it is present.
    let msg = `${res.status} ${res.statusText}`;
    try {
      const j = await res.json();
      if (j.error) msg = j.error;
    } catch { /* not JSON; keep the status line */ }
    // A viewer's write refusal is policy, not a fault: say what it means and
    // who can change it. Matched on the server's exact wording (errRoleReadOnly
    // in write.go), so any other 403 keeps its own message.
    const forbidden = res.status === 403 && msg === "workspace role does not permit writes";
    if (forbidden) msg = "You have read-only access to this bench. Ask an owner to change your role.";
    // The status rides along so a caller can tell "not there" from "could
    // not ask": a missing page offers a way on, a failed fetch offers Reload.
    const err = new Error(msg);
    err.status = res.status;
    if (forbidden) err.forbidden = true;
    throw err;
  }

  const data = await res.json();
  const etag = res.headers.get("ETag");
  if (method === "GET" && etag) etagCache.set(path, { etag, data: Object.freeze(data) });
  return data;
};

// The API requires a bearer token (kiln admin token create). The token lives
// in localStorage; a rejected one falls back here rather than looping. The
// guard stops concurrent 401s from re-rendering the form under the user's
// fingers.
let tokenFormShown = false;
function showTokenForm(hadToken) {
  if (tokenFormShown) return;
  tokenFormShown = true;
  $("main").classList.remove("bleed");
  $("main").innerHTML = `
    ${hadToken ? `<div class="banner" role="alert">That token was rejected. It may be revoked or expired.</div>` : ""}
    <svg class="logo logo-signin" aria-hidden="true"><use href="#logo-mark"/></svg>
    <h1>Sign in</h1>
    ${state.githubSignIn ? `
      <p class="hint">Sign in with your GitHub account:</p>
      <a class="btn" href="/auth/github/login">Sign in with GitHub</a>
      <p class="hint login-alt">Or use an access token.</p>` : `
      <p class="hint">Sign-in requires an access token. Create one with
        <code>kiln admin token create --login you</code>.
        The token is stored only in this browser.</p>`}
    <input id="token-input" type="password" placeholder="kiln_…" aria-label="Access token"
           autocomplete="off" spellcheck="false">
    <button id="token-save" class="btn">Save token</button>`;
  const save = () => {
    const v = $("token-input").value.trim();
    if (!v) return;
    localStorage.setItem(TOKEN_KEY, v);
    location.reload();
  };
  $("token-save").addEventListener("click", save);
  $("token-input").addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
  $("token-input").focus();
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// unesc inverts esc for text captured AFTER whole-source escaping -- wikilink
// targets must be compared against real slugs, not entity-encoded ones.
// &amp; must be last or double-encoded input would double-decode.
const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

// safeURL admits only destinations that cannot execute script: http(s),
// internal hash routes, and same-origin API paths -- which is how a figure
// recovered from a document is served. Anything else renders as text, which
// fails safe.
//
// The API form is deliberately narrow: a leading "/api/v1/" and no "//" that
// would make it protocol-relative and therefore off-origin.
const safeURL = (u) =>
  /^(https?:\/\/|#\/)/.test(u) || (/^\/api\/v1\//.test(u) && !u.startsWith("//")) ? u : null;

// imageURL is the narrower question for an <img>: may the browser FETCH this?
// A page body is written by a model reading arbitrary sources, so an image in
// it can name any host -- and every reader's browser would request it on
// render, with a query string that can carry whatever the model was fed. That
// is a zero-click channel out of the wiki, so only this origin's own files
// (figures served from /api/v1/, which the CSP's img-src 'self' also admits)
// are drawn. Anything off-origin is shown as a link the reader chooses to
// follow. Resolved against the page's origin, not matched by prefix, so
// "//host/x" and "/\host" cannot sneak through as relative paths.
const imageURL = (u) => {
  const url = safeURL(u);
  if (!url || url.startsWith("#/")) return null;
  try {
    return new URL(unesc(url), location.href).origin === location.origin ? url : null;
  } catch { return null; }
};

// externalImageHTML stands in for an image that is not drawn: a link whose
// text says what it is, so nothing is silently dropped and nothing is fetched
// until someone clicks.
function externalImageHTML(alt, url) {
  let host = "";
  try { host = new URL(unesc(url)).host; } catch { /* label falls back to alt */ }
  const label = alt || esc(host) || "image";
  return `<a class="ext-image" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
    + `<span class="hint"> (external image${host && alt ? ` on ${esc(host)}` : ""}, not loaded)</span>`;
}

// A very small markdown subset: enough to read a generated page without
// shipping a parser. Everything is escaped first, so page content is data.
// headingOffset shifts markdown headings: 0 for artifacts (whose # is the
// page title), 1 for pages (whose <h1> is rendered by the chrome). cites
// collects the files the body cites, for the reader's Sources list; a caller
// with no list to fill gets a private one, so markers still number from 1.
function renderMarkdown(src, headingOffset = 1, cites = newCites()) {
  const outer = citeSink;
  citeSink = cites;
  try {
    return markdownHTML(src, headingOffset);
  } finally {
    citeSink = outer;
  }
}

function markdownHTML(src, headingOffset) {
  // Artifacts arrive with their frontmatter fence intact; metadata is chrome
  // here, not prose, and the --- fences would otherwise render as rules.
  src = src.replace(/^﻿?\s*---\n[\s\S]*?\n---\n/, "");
  const lines = esc(src).split("\n");
  let html = "", inCode = false, listType = null, para = [];

  const closeList = () => { if (listType) { html += `</${listType}>`; listType = null; } };
  const openList = (t) => { if (listType !== t) { closeList(); html += `<${t}>`; listType = t; } };
  // Consecutive prose lines join into one paragraph; markdown hard-wrapped at
  // 80 columns must not become one <p> per line.
  const flushPara = () => {
    if (para.length) { html += `<p>${inline(para.join(" "))}</p>`; para = []; }
  };
  const isTableRow = (s) => /^\s*\|.*\|\s*$/.test(s);
  const isTableRule = (s) => /^\s*\|[\s:|-]+\|\s*$/.test(s);
  // Cells split on unescaped pipes only, and `\|` becomes a literal pipe, as
  // in GFM: a model writes [[slug\|Alias]] in a table because a bare pipe
  // would end the cell there.
  const splitRow = (s) => s.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, "|"));

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw.trimStart().startsWith("```")) {
      flushPara(); closeList();
      html += inCode ? "</code></pre>" : "<pre><code>";
      inCode = !inCode;
      continue;
    }
    if (inCode) { html += raw + "\n"; continue; }

    // A pipe row followed by a |---| rule opens a table; rows are consumed
    // until the first non-row line.
    if (isTableRow(raw) && isTableRule(lines[i + 1] ?? "")) {
      flushPara(); closeList();
      html += "<table><thead><tr>" +
        splitRow(raw).map((c) => `<th>${inline(c)}</th>`).join("") +
        "</tr></thead><tbody>";
      i += 1;
      while (isTableRow(lines[i + 1] ?? "")) {
        i += 1;
        html += "<tr>" + splitRow(lines[i]).map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>";
      }
      html += "</tbody></table>";
      continue;
    }

    const heading = raw.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushPara(); closeList();
      const level = Math.min(heading[1].length + headingOffset, 6);
      // No marker in a heading: the contents list is built from its text, and
      // a stray digit there would read as part of the title. The file still
      // counts as cited.
      html += `<h${level}>${inline(heading[2], false)}</h${level}>`;
      continue;
    }
    if (/^\s*(---+|\*\*\*+)\s*$/.test(raw)) { flushPara(); closeList(); html += "<hr>"; continue; }

    // An image alone on a line is a figure, not a word in a sentence: it gets
    // <figure>/<figcaption> rather than an <img> inside a <p>. Handled here at
    // block level because a <figure> nested in a <p> is invalid HTML, and the
    // caption is the thing that makes a chart legible to someone who cannot
    // see it well or at all.
    const standalone = raw.trim().match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
    if (standalone) {
      const u = imageURL(standalone[2]);
      if (u) {
        flushPara(); closeList();
        const alt = standalone[1];
        html += `<figure class="page-figure">` +
          `<img src="${u}" alt="${alt}" loading="lazy" decoding="async" referrerpolicy="no-referrer">` +
          (alt ? `<figcaption>${inline(alt)}</figcaption>` : "") +
          `</figure>`;
        continue;
      }
      // An unresolved figure reference falls through to prose, where it
      // renders as the literal text it is -- or, for an off-origin image, as a
      // link to it. Visible and diagnosable beats a broken image icon.
    }
    if (/^\s*[-*]\s+/.test(raw)) {
      flushPara(); openList("ul");
      html += `<li>${inline(raw.replace(/^\s*[-*]\s+/, ""))}</li>`;
      continue;
    }
    if (/^\s*\d+\.\s+/.test(raw)) {
      flushPara(); openList("ol");
      html += `<li>${inline(raw.replace(/^\s*\d+\.\s+/, ""))}</li>`;
      continue;
    }
    if (raw.trimStart().startsWith("&gt;")) {
      flushPara(); closeList();
      html += `<blockquote>${inline(raw.replace(/^\s*&gt;\s?/, ""))}</blockquote>`;
      continue;
    }
    if (raw.trim() === "") { flushPara(); closeList(); continue; }
    closeList();
    para.push(raw.trim());
  }
  flushPara();
  closeList();
  if (inCode) html += "</code></pre>";
  return html;
}

// autoHeadingOffset picks the shift that makes a body's shallowest heading an
// <h2>. The chrome renders the page's own <h1>, so a page whose sections are
// all "##" would open at <h3> and skip a level -- WCAG 1.3.1 asks for an
// unbroken outline, and a fixed offset cannot give one across pages that
// disagree about where their headings start. Relative nesting is preserved:
// only the whole ladder moves.
function autoHeadingOffset(src) {
  let min = 7;
  for (const m of String(src ?? "").matchAll(/^(#{1,6})\s+/gm)) {
    min = Math.min(min, m[1].length);
  }
  return min === 7 ? 1 : 2 - min;
}

// ---- citations ----------------------------------------------------------------
// Generated pages cite their sources inline, in several dialects: backticked
// (`File Name.md:236-239`), bare (File Name.md:356-363), quoted
// ("Name.md":734-761), with line lists (:39, 82-113), and grouped with
// path-less refs that inherit the file before them (`x.md:12-16`, `:25-29`).
// Rendered as written, several to a paragraph, they read as plumbing. The
// reader draws each as a numbered superscript marker and lists the files under
// Provenance.
//
// The pass tokenises rather than substitutes: findCites returns the spans that
// are citation groups, inline() renders the text between them exactly as
// before, and the marker markup is built from parsed fields. Nothing in-band
// marks where a marker goes, so there is no placeholder a page could forge,
// and no marker ever passes through the link or emphasis transforms. A group
// is all refs or it is left alone: "(a.md:3; see [[read-ai]])" is prose.

// CITE_SPAN bounds a group. It is also what keeps the scan linear: each "("
// looks at most this far ahead, so hostile input cannot make it quadratic.
const CITE_SPAN = 300;
// A cited path names a file: it ends in an extension. "(ratio 3:1)" does not.
const CITE_EXT = /\.[a-z][a-z0-9]{0,7}$/i;

// citeLeadIn says whether a would-be path opens with prose: "(see Report.md:3)",
// "(per the Q3 deck.pptx:4)", "(Source: report.md:3)", "(Fig. 2.b:3)". Such a
// group is a sentence that mentions a file, and turning it into a marker would
// file "see Report.md" as a source. Lowercase words only, for the plain ones --
// file names are written capitalised far more often than prose is -- while a
// label ending in a colon, or a reference abbreviation, is prose in any case.
const CITE_LEAD_WORDS = new Set(["see", "per", "in", "from", "via", "also", "and", "or",
  "compare", "citing", "quoting", "source", "sources", "the", "a", "an", "at", "on",
  "page", "table", "figure", "chapter", "section"]);
const CITE_LEAD_ABBR = /^(?:cf|e\.g|i\.e|fig|figs|p|pp|ch|sec|vol|no|eq|esp|viz)\.,?$/i;
function citeLeadIn(path) {
  const first = path.split(" ", 1)[0];
  if (first === path) return false; // a single word is the file name itself
  return CITE_LEAD_WORDS.has(first) || /:$/.test(first) || CITE_LEAD_ABBR.test(first);
}

let citeSink = null;
const newCites = () => ({ files: [], byKey: new Map(), next: 1 });

// citeKey is the identity of a cited file: its whole path, normalised. Two
// files that share a basename in different folders are two sources.
const citeKey = (path) => path.replace(/\s+/g, " ").trim().replace(/^\.\//, "").toLowerCase();

// noteCite records a citation. Numbers go to files in the order a marker first
// names them; a file cited only where no marker is drawn (a heading, the deck)
// is listed without one.
function noteCite(cites, path, ranges, numbered) {
  const key = citeKey(path);
  let f = cites.byKey.get(key);
  if (!f) {
    // ranges keeps first-seen order for display; seen makes the duplicate
    // check constant-time, so a page citing one file thousands of times
    // stays linear.
    f = { key, path, ranges: [], seen: new Set(), num: 0 };
    cites.byKey.set(key, f);
    cites.files.push(f);
  }
  for (const r of ranges) {
    if (!f.seen.has(r)) { f.seen.add(r); f.ranges.push(r); }
  }
  if (numbered && !f.num) f.num = cites.next++;
  return f;
}

// parseCites reads the inside of one parenthesised group, as raw text, into
// refs -- [{path, ranges}] -- or answers null if anything in it is not a ref.
// A hand-rolled scanner rather than one regex: the grammar has a comma that
// either continues a line list or starts the next file, and only what follows
// it can tell which.
function parseCites(inner) {
  const n = inner.length;
  const refs = [];
  let i = 0, path = "";
  const isDigit = (c) => c >= "0" && c <= "9";
  const skipWS = () => { while (i < n && /\s/.test(inner[i])) i++; };
  const digits = () => {
    const s = i;
    while (i < n && isDigit(inner[i])) i++;
    return inner.slice(s, i);
  };
  // A range is N or N-M, written with a hyphen or an en dash; it is shown with
  // the dash, so "1-8" and "1–8" read the same.
  const range = () => {
    const a = digits();
    if (!a) return "";
    const save = i;
    skipWS();
    if (inner[i] === "-" || inner[i] === "–") {
      i++;
      skipWS();
      const b = digits();
      if (b) return `${a}–${b}`;
    }
    i = save;
    return a;
  };
  for (;;) {
    skipWS();
    const tick = inner[i] === "`";
    if (tick) i++;
    let p = null;
    // "Name.md":12 quotes the path and leaves the lines outside.
    if (inner[i] === '"') {
      let q = inner.indexOf('"', i + 1);
      while (q !== -1 && !(inner[q + 1] === ":" && isDigit(inner[q + 2]))) q = inner.indexOf('"', q + 1);
      if (q !== -1) { p = inner.slice(i + 1, q); i = q + 1; }
    }
    if (p === null) {
      const s = i;
      while (i < n && inner[i] !== "`" && !(inner[i] === ":" && isDigit(inner[i + 1]))) i++;
      p = inner.slice(s, i);
    }
    if (inner[i] !== ":") return null;
    i++;
    p = p.replace(/\s+/g, " ").trim();
    if (p) {
      // A URL with a port ("host.com:8080") is not a file.
      if (!CITE_EXT.test(p) || p.includes("://") || /[[\]]/.test(p) || citeLeadIn(p)) return null;
      path = p;
    } else if (!path) {
      return null; // a path-less ref needs a file before it to inherit
    }
    const first = range();
    if (!first) return null;
    const ranges = [first];
    // ", 82-113" continues the line list only if a separator or the end comes
    // next; ", b.md:3" is the next ref.
    for (;;) {
      const save = i;
      skipWS();
      if (inner[i] !== ",") { i = save; break; }
      i++;
      skipWS();
      const r = range();
      const after = i;
      skipWS();
      if (r && (i === n || inner[i] === "," || inner[i] === ";" || inner[i] === "`")) {
        ranges.push(r);
        i = after;
        continue;
      }
      i = save;
      break;
    }
    skipWS();
    if (tick) {
      if (inner[i] !== "`") return null;
      i++;
      skipWS();
    }
    refs.push({ path, ranges });
    if (i >= n) return refs;
    if (inner[i] !== "," && inner[i] !== ";") return null;
    i++;
  }
}

// insideLink says whether the group at [open, close) sits in a link's text, a
// link's URL, an image's alt or a wikilink's alias. Those stay plain text: a
// marker there would nest a button inside a link, and an alt attribute cannot
// hold markup at all. Bounded scans both ways, like the rest of the pass.
function insideLink(text, open, close) {
  // In a URL: walking back over URL characters reaches the "](" that opened it.
  for (let i = open - 1, stop = Math.max(0, open - CITE_SPAN); i > stop; i--) {
    const c = text[i];
    if (c === ")" || /\s/.test(c)) break;
    if (c === "(" && text[i - 1] === "]") return true;
  }
  // In brackets: an unclosed "[" before, and a "]" after with no "[" between.
  for (let i = open - 1, stop = Math.max(0, open - CITE_SPAN); i >= stop; i--) {
    if (text[i] === "]") return false;
    if (text[i] === "[") {
      for (let j = close, end = Math.min(text.length, close + CITE_SPAN); j < end; j++) {
        if (text[j] === "[") return false;
        if (text[j] === "]") return true;
      }
      return false;
    }
  }
  return false;
}

// findCites lists the citation groups in text as {start, end, refs}, start at
// the "(" and end past the ")". decode turns a group's text back into what was
// written: inline() sees entity-escaped source and passes unesc.
//
// One pass, left to right, with every indexOf result reused until the scan
// moves past it, so the whole thing is linear in the input. A group inside a
// code span (an odd number of backticks before it) is code, not a citation.
function findCites(text, decode = (s) => s) {
  const out = [];
  let ticks = 0, counted = 0;
  let open = text.indexOf("("), close = -1, nextOpen = -1;
  while (open !== -1) {
    if (close <= open) close = text.indexOf(")", open + 1);
    if (close === -1) break;
    if (nextOpen <= open) nextOpen = text.indexOf("(", open + 1);
    // Only the innermost parentheses can be a group.
    if (nextOpen !== -1 && nextOpen < close) { open = nextOpen; continue; }
    for (; counted < open; counted++) if (text[counted] === "`") ticks++;
    if (close - open <= CITE_SPAN && ticks % 2 === 0 && !insideLink(text, open, close)) {
      const refs = parseCites(decode(text.slice(open + 1, close)));
      if (refs) out.push({ start: open, end: close + 1, refs });
    }
    open = nextOpen;
  }
  return out;
}

// citeMarkers records one group and draws its markers: one per file, so a
// group citing two places in the same file is one marker. The marker is a
// button, not a link -- a hash link would route -- and its accessible name is
// short; the path is in the card it opens.
function citeMarkers(refs, markers) {
  const sink = citeSink || newCites();
  const perFile = new Map();
  for (const r of refs) {
    const f = noteCite(sink, r.path, r.ranges, markers);
    if (!perFile.has(f)) perFile.set(f, new Set());
    for (const x of r.ranges) perFile.get(f).add(x);
  }
  if (!markers) return "";
  return [...perFile].map(([f, set]) => {
    const ranges = [...set];
    const one = ranges.length === 1 && !ranges[0].includes("–");
    const spoken = ranges.map((x) => x.split("–").join(" to ")).join(", ");
    return `<sup class="cite"><button type="button" class="cite-btn" data-src="${esc(f.path)}"`
      + ` data-lines="${esc(ranges.join(", "))}"`
      + ` aria-label="Source ${f.num}, line${one ? "" : "s"} ${esc(spoken)}">${f.num}</button></sup>`;
  }).join("");
}

// inline renders one block's text. Citation groups are cut out first and drawn
// as markers (markers=false drops them, still counting the file as cited); the
// space before a group goes with it, so "a claim (x.md:1)." reads "a claim¹.".
function inline(text, markers = true) {
  const groups = findCites(text, unesc);
  if (!groups.length) return inlineSpans(text, markers);
  const piece = emphasisPieces(text, groups);
  let html = "";
  groups.forEach((c, k) => {
    html += inlineSpans(piece(k).trimEnd(), markers) + citeMarkers(c.refs, markers);
  });
  return html + inlineSpans(piece(groups.length), markers);
}

// emphasisPieces returns piece(k): the text before group k (or after the last
// group), with any emphasis that spans a group closed before it and reopened
// after it. Cutting "**Revenue grew 20% (r.md:3).**" at the group would leave
// each half an unpaired "**" that renders as literal asterisks; instead the
// halves read "**Revenue grew 20%**" and "**.**", and the marker sits between
// them. Only delimiter characters move -- nothing is inserted that a page could
// also write -- and the spans are found the way inlineSpans would find them:
// outside code spans, which are blanked to keep the offsets.
const EMPHASIS = [
  [/\*\*([^*]+)\*\*/g, "**", 0],
  [/~~([^~]+)~~/g, "~~", 0],
  [/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "*", 1], // group 1 is the char before
];
function emphasisPieces(text, groups) {
  const masked = text.replace(/`[^`]+`/g, (m) => " ".repeat(m.length));
  // before(p) counts the groups that end at or before p: the index of the
  // piece holding p. Binary search, so the work stays near-linear however
  // many groups and spans a block holds.
  const before = (p) => {
    let lo = 0, hi = groups.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (groups[mid].end <= p) lo = mid + 1; else hi = mid; }
    return lo;
  };
  const spans = [];
  for (const [re, d, lead] of EMPHASIS) {
    for (const m of masked.matchAll(re)) {
      const a = m.index + (lead ? m[1].length : 0), b = m.index + m[0].length, L = d.length;
      const k = before(a + L - 1); // first group that could lie inside
      if (k < groups.length && groups[k].start >= a + L && groups[k].end <= b - L) {
        spans.push({ a, b, d, L, first: before(a), last: before(b - 1) });
      }
    }
  }
  spans.sort((x, y) => x.a - y.a || y.b - x.b); // outer spans first
  // Each piece sees only the spans that reach into it.
  const reach = Array.from({ length: groups.length + 1 }, () => []);
  for (const sp of spans) for (let k = sp.first; k <= sp.last; k++) reach[k].push(sp);
  const bounds = (k) => [k ? groups[k - 1].end : 0, k < groups.length ? groups[k].start : text.length];
  return (k) => {
    const [s, e] = bounds(k);
    if (!reach[k].length) return text.slice(s, e);
    const ins = new Array(e - s + 1).fill(""), drop = new Array(e - s).fill(false);
    for (const { a, b, d, L } of reach[k]) {
      for (let i = Math.max(a, s); i < Math.min(a + L, e); i++) drop[i - s] = true;
      for (let i = Math.max(b - L, s); i < Math.min(b, e); i++) drop[i - s] = true;
      // Wrap the non-blank part of this piece that lies inside the span.
      let lo = Math.max(s, a + L), hi = Math.min(e, b - L);
      while (lo < hi && /\s/.test(text[lo])) lo++;
      while (hi > lo && /\s/.test(text[hi - 1])) hi--;
      if (lo >= hi) continue;
      ins[lo - s] += d;          // outer opens first
      ins[hi - s] = d + ins[hi - s]; // inner closes first
    }
    let out = "";
    for (let i = s; i < e; i++) out += ins[i - s] + (drop[i - s] ? "" : text[i]);
    return out + ins[e - s];
  };
}

// inlineSpans runs the span-level transforms on non-code text only: code spans
// are carved out first so `**ptr` stays literal and paths in backticks are
// never linkified -- paths and shas are load-bearing here.
//
// A code span that is nothing but a citation -- "Evidence `Notes.md:27-34` --
// ..." with no parentheses, which list items write constantly -- is one, and
// gets a marker like a parenthesised group (the space before it goes too). It
// must parse whole under the same rules: `foo.md` alone, `x:1` or
// `main.go:42 extra` stay code.
function inlineSpans(text, markers = true) {
  const out = [];
  for (const seg of text.split(/(`[^`]+`)/)) {
    if (seg.startsWith("`") && seg.endsWith("`") && seg.length > 1) {
      const body = seg.slice(1, -1);
      const refs = body.length <= CITE_SPAN ? parseCites(unesc(body)) : null;
      if (refs) {
        if (out.length) out[out.length - 1] = out[out.length - 1].trimEnd();
        out.push(citeMarkers(refs, markers));
      } else {
        out.push(`<code>${body}</code>`);
      }
      continue;
    }
    out.push(inlineText(seg));
  }
  return out.join("");
}

// wikiSlug is the slug a [[target]] names: its last path segment, less ".md".
const wikiSlug = (target) => target.split("/").pop().replace(/\.md$/, "");

function inlineText(text) {
  return text
    // Images before links, since the syntaxes nest.
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, url) => {
      const u = imageURL(url);
      if (u) return `<img src="${u}" alt="${alt}" loading="lazy" referrerpolicy="no-referrer">`;
      const link = safeURL(url);
      return link && !link.startsWith("#/") ? externalImageHTML(alt, link) : m;
    })
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
      const u = safeURL(url);
      if (!u) return m;
      const ext = u.startsWith("#/") ? "" : ` target="_blank" rel="noopener"`;
      return `<a href="${u}"${ext}>${label}</a>`;
    })
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    // `\|` separates an alias too, as in wiki/links.go; the lazy target leaves
    // the backslash for the separator, so the slug does not end in one.
    .replace(/\[\[([^\]|]+?)(?:\\?\|([^\]]+))?\]\]/g, (_, target, alias) => {
      // The captured target is entity-encoded (the whole source was escaped
      // first); decode before comparing with real slugs or any page whose
      // name contains & or an apostrophe renders as a false dead link.
      const slug = unesc(wikiSlug(target));
      // An unaliased link reads as its target's title; a dead one has no
      // title to show, so it keeps the slug it asked for.
      const label = alias || esc(state.slugs.has(slug) ? titleOf(slug) || slug : slug);
      // A link to a page that does not exist is drawn as a gap rather than
      // hidden: it is the wiki saying what it wants and does not have.
      return state.slugs.has(slug)
        ? `<a class="wikilink" href="#/page/${encodeURIComponent(slug)}">${label}</a>`
        : `<span class="wikilink dead" title="No page for ${esc(slug)} yet">${label}</span>`;
    });
}

const TYPE_ORDER = ["synthesis", "entity", "concept", "source", "comparison", "query"];
const TYPE_LABELS = {
  synthesis: "Synthesis", entity: "Entities", concept: "Concepts",
  source: "Sources", comparison: "Comparisons", query: "Queries",
};

// treeFilter is the sidebar quick-filter; lastActiveSlug lets filter
// re-renders keep aria-current without each caller re-passing it.
let treeFilter = "";
let lastActiveSlug = null;

const collapsedKey = () => `kiln.tree.collapsed.${state.workspace}`;
const recentKey = () => `kiln.recent.${state.workspace}`;

// rememberRecent MRUs a visited page for the sidebar's Recent group.
function rememberRecent(slug) {
  const rec = lsGet(recentKey(), []).filter((s) => s !== slug);
  rec.unshift(slug);
  lsSet(recentKey(), rec.slice(0, 5));
}

function treeLink(p, active, idx) {
  const current = p.slug === active ? ' aria-current="page"' : "";
  const label = idx ? fuzzyHi(p.title || p.slug, idx) : esc(p.title || p.slug);
  // The rail truncates long titles; the title attribute is how a pointer reads
  // the rest, and it names the freshness the dot only colours.
  const f = freshnessOf(p);
  const tip = `${p.title || p.slug}${f === FRESH_UNKNOWN ? "" : ` — ${f.word}`}`;
  return `<a href="#/page/${encodeURIComponent(p.slug)}" title="${esc(tip)}"${current}>${freshDot(p)}<span>${label}</span></a>`;
}

function treeGroup(type, label, links, collapsed) {
  return `<details class="tree-group" data-type="${esc(type)}"${collapsed ? "" : " open"}>
    <summary class="group-label">${esc(label)}<span class="count">${links.length}</span></summary>
    ${links.join("")}
  </details>`;
}

function renderTree(active) {
  lastActiveSlug = active;
  const byType = {};
  for (const p of state.pages) (byType[p.type] ||= []).push(p);

  // Filter mode: one flat matcher pass, groups forced open, matches
  // highlighted -- the same fuzzy the palette uses.
  if (treeFilter) {
    let html = "", matches = 0;
    for (const type of TYPE_ORDER) {
      const group = byType[type];
      if (!group) continue;
      const hits = [...group].sort(byTitle)
        .map((p) => ({ p, m: fuzzy(treeFilter, p.title || p.slug) }))
        .filter((x) => x.m);
      if (!hits.length) continue;
      matches += hits.length;
      html += treeGroup(type, TYPE_LABELS[type],
        hits.map((x) => treeLink(x.p, active, x.m.idx)), false);
    }
    $("filter-status").textContent = `${matches} page${matches === 1 ? "" : "s"} match`;
    // The box narrows the tree by title, and nothing here has ever read what a
    // page says. Someone typing a word that lives in the prose -- which is most
    // words -- gets an empty tree from the only search-shaped control on screen
    // and concludes search is broken, when the full-text index behind it would
    // have answered. So the offer to actually search is part of the result, not
    // a thing to know: it is always the last row while filtering, and the only
    // row when nothing matched.
    const offer = `<a class="tree-fulltext" href="#/search/${encodeURIComponent(treeFilter)}">
      Search every page for <strong>${esc(treeFilter)}</strong><kbd>⏎</kbd></a>`;
    $("tree").innerHTML = html
      ? html + offer
      : `<div class="hint tree-empty">No page titles match <strong>${esc(treeFilter)}</strong>.</div>${offer}`;
    return;
  }
  $("filter-status").textContent = "";

  const collapsed = new Set(lsGet(collapsedKey(), []));
  let html = "";

  // Recent first: the pages someone actually returns to. Deleted pages drop
  // out by checking against the live slug set.
  const titleBySlug = new Map(state.pages.map((p) => [p.slug, p]));
  const recent = lsGet(recentKey(), []).filter((s) => state.slugs.has(s));
  if (recent.length) {
    html += treeGroup("__recent", "Recent",
      recent.map((s) => treeLink(titleBySlug.get(s), active)), collapsed.has("__recent"));
  }

  for (const type of TYPE_ORDER) {
    const group = byType[type];
    if (!group) continue;
    const sorted = [...group].sort(byTitle);
    html += treeGroup(type, TYPE_LABELS[type],
      sorted.map((p) => treeLink(p, active)), collapsed.has(type));
  }
  $("tree").innerHTML = html || `<div class="hint tree-empty">Pages appear here after the first ingest.</div>`;

  // Persist collapse state -- but never while a filter forces groups open.
  for (const det of $("tree").querySelectorAll("details.tree-group")) {
    det.addEventListener("toggle", () => {
      if (treeFilter) return;
      const set = new Set(lsGet(collapsedKey(), []));
      if (det.open) set.delete(det.dataset.type);
      else set.add(det.dataset.type);
      lsSet(collapsedKey(), [...set]);
    });
  }
}

function setNav(view) {
  // Document-wide, not .nav-only: Members and Agent access live in the avatar
  // menu in the top bar and would otherwise never mark themselves.
  for (const a of document.querySelectorAll("a[data-view]")) {
    if (a.dataset.view === view) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  syncNavForEmptyBench();
}

// On a bench with nothing built, "Overview" is a promise the app cannot keep
// and the reading views lead nowhere. The entry says what it does instead,
// and the views that cannot have content yet are visibly inert rather than
// silently empty -- a disabled-looking link the user can still click beats
// four identical empty pages they have to discover one by one.
function syncNavForEmptyBench() {
  const empty = state.workspace && !state.pages.length;
  // The label only -- the entry also carries a glyph, which textContent on the
  // anchor itself would delete.
  const overview = document.querySelector('.nav a[data-view="overview"] span');
  if (overview) overview.textContent = empty ? "Get started" : "Overview";
  for (const view of ["index", "graph", "log"]) {
    const a = document.querySelector(`.nav a[data-view="${view}"]`);
    if (a) a.classList.toggle("nav-waiting", Boolean(empty));
  }
}

const setTitle = (s) => { document.title = s ? `${s} · kiln` : "kiln"; };

// No inline handlers anywhere: the CSP allows only the hashed script block,
// so a retry button is wired up after insertion.
const banner = (err, retry) => `<div class="banner" role="alert">${esc(err.message)}
  ${retry ? `<button id="banner-retry">Reload</button>` : ""}</div>`;
const wireBannerRetry = () =>
  $("banner-retry")?.addEventListener("click", () => location.reload());

// sizeBars applies the percentage widths written as data-w. A bar's width is
// data, but the CSP (style-src 'self') refuses a style attribute, so it is set
// through the CSSOM after insertion rather than baked into the markup.
function sizeBars(root = document) {
  for (const el of root.querySelectorAll("[data-w]")) el.style.width = `${el.dataset.w}%`;
}

// beginView starts a navigation: bumps the token, resets scroll and focus
// (the SPA equivalent of a page load), and shows a delayed loading state so
// slow fetches don't read as dead clicks while fast ones don't flash.
let lastViewKey = null;
function beginView(title, view, activeSlug) {
  // Tear down the departing view's observers and timers BEFORE the token
  // moves: nothing stale may ever touch the incoming view's DOM.
  runViewCleanups();
  hideCite(); // its marker is about to leave the DOM, by hash or by refresh
  const my = ++nav;
  setTitle(title);
  setNav(view);
  renderTree(activeSlug ?? null);
  document.body.classList.remove("nav-open", "inbox-detail-open");
  $("menu").setAttribute("aria-expanded", "false");
  // Navigating dismisses the run popover: it is anchored to chrome, not to the
  // view, and would otherwise hang over whatever came next. Keyed on which view
  // this is, not on the fact that beginView ran: several views re-render
  // themselves on a timer while a build moves, and closing the popover on a
  // refresh would snatch it shut every five seconds -- while a build moves is
  // exactly when someone has it open.
  const key = `${view || "page"}:${activeSlug ?? ""}`;
  if (key !== lastViewKey) { closeRunPop(); lastViewKey = key; }
  const m = $("main");
  // The view name drives the layout width: prose views keep the reading
  // measure, data views use the room they need.
  m.dataset.view = view || "page";
  m.setAttribute("aria-busy", "true");
  m.focus({ preventScroll: true });
  window.scrollTo(0, 0);
  // Skeleton only when loading is actually slow: the 150ms delay keeps the
  // common cached/304 path flash-free.
  setTimeout(() => {
    if (my === nav && m.getAttribute("aria-busy") === "true") {
      m.innerHTML = `<div class="skel" aria-hidden="true">
        <div class="skel-title"></div>
        <div class="skel-line"></div><div class="skel-line"></div>
        <div class="skel-line short"></div>
      </div><span class="sr-only">Loading…</span>`;
    }
  }, 150);
  return {
    current: () => my === nav,
    done: (html) => {
      if (my !== nav) return false;
      m.removeAttribute("aria-busy");
      m.innerHTML = html;
      settleMain(m);
      return true;
    },
  };
}

// settleMain finishes a view's swap into <main>, for legacy markup (done())
// and ported components (showPorted) alike.
function settleMain(m) {
  // Three views run a full-bleed layout that supplies its own padding, and
  // the same three also render ordinary content -- an empty graph, a page
  // that failed to load, a search result list. Which one just happened is
  // a property of the markup, not of the view's name, so it is read back
  // off the markup rather than assumed from the route.
  m.classList.toggle("bleed",
    Boolean(m.querySelector(":scope > .reader, :scope > .inbox, :scope > .graph-view")));
  // Entrance animation on already-committed content only: an exit
  // animation would delay the swap behind a timer, which is exactly the
  // race the nav token exists to prevent.
  m.classList.remove("view-in");
  void m.offsetWidth;
  m.classList.add("view-in");
}

// pagerFor renders prev/next within the page's type group, in exactly the
// order the sidebar shows -- byTitle over a copy, never sorting state.pages
// in place (its arrays may alias frozen cache entries).
function pagerFor(p) {
  const group = state.pages.filter((x) => x.type === p.type).slice().sort(byTitle);
  const i = group.findIndex((x) => x.slug === p.slug);
  if (i === -1 || group.length < 2) return "";
  const prev = group[i - 1], next = group[i + 1];
  const link = (pg, rel, label) => pg
    ? `<a href="#/page/${encodeURIComponent(pg.slug)}" rel="${rel}">${label}</a>`
    : `<span></span>`;
  return `<nav class="pager" aria-label="Adjacent pages">
    ${link(prev, "prev", `← ${esc(prev?.title || prev?.slug || "")}`)}
    ${link(next, "next", `${esc(next?.title || next?.slug || "")} →`)}
  </nav>`;
}

// buildTOC post-processes the rendered page: ids are assigned to real DOM
// nodes (property assignment injects nothing), the renderer stays untouched.
// TOC entries are buttons, not #fragment links -- a bare fragment would
// rewrite location.hash and remount the whole view through the router.
function buildTOC() {
  const box = $("toc-box"), rows = $("toc-rows");
  if (!box || !rows) return;
  const headings = [...document.querySelectorAll("#main .prose h2, #main .prose h3")];
  // Under three headings the contents list is a restatement of the page.
  if (headings.length < 3) return;

  const seen = new Map();
  for (const h of headings) {
    let id = "h-" + (h.textContent || "").toLowerCase().trim()
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const n = (seen.get(id) || 0) + 1;
    seen.set(id, n);
    if (n > 1) id += `-${n}`;
    h.id = id;
    h.tabIndex = -1; // focus target for TOC jumps
  }

  for (const h of headings) {
    const btn = document.createElement("button");
    btn.className = "toc-link";
    btn.textContent = h.textContent;
    btn.addEventListener("click", () => {
      h.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
      h.focus({ preventScroll: true });
    });
    rows.append(btn);
  }
  box.hidden = false;

  // Scrollspy: highlight the section currently in the top third of the
  // viewport. Disconnected via onViewCleanup so a stale observer can never
  // touch the next view.
  const buttons = [...rows.querySelectorAll(".toc-link")];
  const mark = (i) => buttons.forEach((b, j) => {
    b.classList.toggle("active", i === j);
    if (i === j) b.setAttribute("aria-current", "true");
    else b.removeAttribute("aria-current");
  });
  const observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) { mark(headings.indexOf(e.target)); break; }
    }
  }, { rootMargin: "0px 0px -70% 0px" });
  for (const h of headings) observer.observe(h);
  onViewCleanup(() => observer.disconnect());
}

// ---- wikilink hover previews ------------------------------------------------
// Pointer-only: on touch the first tap must navigate, and long-press fights
// text selection, so the whole feature is skipped there.
const HOVERABLE = matchMedia("(hover: hover) and (pointer: fine)");
let previewTimer = null, previewSlug = null;

// hidePreview returns whether a card was actually dismissed, so the global
// Escape handler can consume the key press.
function hidePreview() {
  clearTimeout(previewTimer);
  previewTimer = null;
  previewSlug = null;
  const card = $("preview");
  const had = !card.hidden;
  card.hidden = true;
  document.querySelector("[aria-describedby='preview']")?.removeAttribute("aria-describedby");
  return had;
}

// plainText flattens markdown to prose for the excerpt: fences and inline
// tokens out, labels kept.
function plainText(md) {
  return md
    .replace(/^﻿?\s*---\n[\s\S]*?\n---\n/, "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, t, a) => a || titleOf(wikiSlug(t)) || wikiSlug(t))
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*`~_|-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function showPreviewFor(link) {
  const href = link.getAttribute("href") || "";
  const slug = decodeURIComponent(href.replace("#/page/", ""));
  clearTimeout(previewTimer);
  previewSlug = slug;

  // Three layers against fetch storms: this cancelable dwell timer, the
  // single-slug in-flight guard below, and the etagCache underneath.
  previewTimer = setTimeout(async () => {
    let p;
    try {
      p = await api(`/workspaces/${encodeURIComponent(state.workspace)}/pages/${encodeURIComponent(slug)}`);
    } catch { return; } // preview is decoration; failures stay silent
    if (previewSlug !== slug || !link.isConnected) return;

    const card = $("preview");
    card.textContent = "";
    const title = document.createElement("div");
    title.className = "pv-title";
    title.textContent = p.title || p.slug;
    const type = document.createElement("div");
    type.className = "pv-type";
    type.textContent = p.type;
    const body = document.createElement("div");
    body.className = "pv-body";
    const words = plainText(p.body).split(" ").slice(0, 40).join(" ");
    body.textContent = words + (words ? "…" : "");
    card.append(title, type, body);

    const r = link.getBoundingClientRect();
    card.hidden = false;
    const below = r.bottom + 12 + card.offsetHeight < innerHeight;
    card.style.top = `${below ? r.bottom + 8 : Math.max(8, r.top - card.offsetHeight - 8)}px`;
    card.style.left = `${Math.min(Math.max(12, r.left), innerWidth - card.offsetWidth - 12)}px`;
    link.setAttribute("aria-describedby", "preview");
  }, 350);
}

// ---- citation cards ---------------------------------------------------------
// A marker opens one shared card naming the file and the lines. Unlike the
// wikilink preview this is not pointer-only: hover, keyboard focus and a tap
// all open it, because on a phone a tap is the only way in. A click never
// toggles it shut -- Enter on an open marker keeps it open -- and it closes on
// Escape, on losing focus, on a click elsewhere, on navigation, and shortly
// after the pointer leaves both the marker and the card. The card itself is
// hoverable, so it can be read without it vanishing (WCAG 1.4.13).
let citeFor = null, citeHideTimer = null;

// hideCite returns whether a card was actually dismissed, so the global Escape
// handler can consume the key press.
function hideCite() {
  clearTimeout(citeHideTimer);
  citeHideTimer = null;
  const card = $("cite-card");
  const had = Boolean(card && !card.hidden);
  if (card) card.hidden = true;
  citeFor?.removeAttribute("aria-describedby");
  citeFor = null;
  return had;
}

function hideCiteSoon() {
  clearTimeout(citeHideTimer);
  citeHideTimer = setTimeout(hideCite, 150);
}

function showCite(btn) {
  clearTimeout(citeHideTimer);
  const card = $("cite-card");
  if (!card || (citeFor === btn && !card.hidden)) return;
  citeFor?.removeAttribute("aria-describedby");
  // textContent only: the path came out of a model-written page.
  card.textContent = "";
  const path = document.createElement("div");
  path.className = "cite-path";
  path.textContent = btn.dataset.src || "";
  const where = document.createElement("div");
  where.className = "cite-where";
  where.textContent = `Lines ${btn.dataset.lines || ""}`;
  card.append(path, where);

  const r = btn.getBoundingClientRect();
  card.hidden = false;
  const below = r.bottom + 12 + card.offsetHeight < innerHeight;
  card.style.top = `${below ? r.bottom + 6 : Math.max(8, r.top - card.offsetHeight - 6)}px`;
  card.style.left = `${Math.min(Math.max(12, r.left - 12), innerWidth - card.offsetWidth - 12)}px`;
  btn.setAttribute("aria-describedby", "cite-card");
  citeFor = btn;
}

// ---- the top bar ------------------------------------------------------------
// Build state is the one piece of state that changes while you are somewhere
// else in the app, so it lives in chrome that persists rather than on the
// Ingest view alone. The pill says whether the bench is firing; the popover
// behind it says what it is firing and what it has spent.
//
// Named apart from sources.js's kilnFiring: both files are classic scripts
// sharing one global scope, where a repeated top-level binding is a SyntaxError
// that takes down the whole UI.
const kilnMark = `<svg class="kiln-flame" viewBox="0 0 24 24" aria-hidden="true">
    <path class="kiln-shell" fill-rule="evenodd" d="M3 22 L3 12 Q3 2 12 2 Q21 2 21 12 L21 22 Z
      M8 22 L8 15 Q8 10 12 10 Q16 10 16 15 L16 22 Z"/>
    <circle class="kiln-glow" cx="12" cy="18.5" r="4.6"/>
    <circle class="kiln-ember" cx="12" cy="18.5" r="2.2"/>
  </svg>`;

const activeRun = () => state.runs.find((r) => r.status === "running")
  || state.runs.find((r) => r.status === "queued") || null;

// renderRunPill draws the bar's rightmost control from whatever the last feed
// said. Both states name themselves in words; the ember only reinforces.
function renderRunPill() {
  const pill = $("run-pill");
  if (!pill) return;
  const live = state.runs.find((r) => r.status === "running");
  const queued = state.runs.find((r) => r.status === "queued");
  $("ingest-live").hidden = !(live || queued);
  // Nothing to say, rather than something untrue: a read-only deployment has
  // no run routes at all, and until the pages arrive an empty feed cannot be
  // told apart from a bench built outside the queue.
  if (state.runsUnavailable || (!state.runs.length && !state.pagesLoaded)) {
    pill.hidden = true;
    return;
  }

  if (live) {
    const done = live.unitsDone || 0, total = live.unitsTotal || 0;
    const pct = total ? Math.round((done / total) * 100) : 0;
    const count = total ? ` · ${done}/${total}` : "";
    pill.className = "run-pill";
    pill.hidden = false;
    pill.title = total ? `Firing — ${done} of ${total} units done` : "Firing";
    pill.setAttribute("aria-label", pill.title);
    pill.innerHTML = `${kilnMark}<span class="run-pill-text">Firing${esc(count)}</span>
      ${total ? `<span class="run-track"><span class="run-pill-fill"></span></span>` : ""}`;
    // CSSOM, not a style attribute: the CSP (style-src 'self') refuses those.
    const fill = pill.querySelector(".run-pill-fill");
    if (fill) fill.style.width = `${pct}%`;
    return;
  }

  // Idle, the pill names what opening it shows: the last build. It used to
  // recite the next-build sentence, which is a good sentence about the
  // schedule and a bad label for a button whose popover is about a run that
  // already happened. The schedule moved into the popover, where it sits
  // beside the run it is the sequel to.
  //
  // A bench with pages and no runs was written outside the queue, and says
  // so. The accessible name always begins with the visible label, so speech
  // input can say what it sees; the longer story is in the popover.
  const last = state.runs[0];
  const written = lastWritten();
  const label = queued ? "Build queued"
    : last ? `Last build · ${relTime(last.created)}`
    : !pagesNoRuns() ? "No builds yet"
    : PHONE.matches ? "Outside queue"
    : written ? `Written ${relTime(written)} · outside the queue`
    : "Written outside the queue";
  pill.className = `run-pill${queued ? "" : " idle"}`;
  pill.hidden = false;
  pill.title = `${label} — open build detail`;
  pill.setAttribute("aria-label", pill.title);
  pill.innerHTML = `<span class="run-pill-text">${esc(label)}</span>`;
}

let runPopOpen = false;
function closeRunPop() {
  if (!runPopOpen) return false;
  runPopOpen = false;
  $("run-pop").hidden = true;
  $("run-pill")?.setAttribute("aria-expanded", "false");
  return true;
}

// renderRunPop lists the units of the run in flight. Everything here comes from
// the same /runs and /runs/{id}/items calls the Ingest feed already makes.
function renderRunPop() {
  const box = $("run-pop");
  const run = activeRun() || state.runs[0];
  // When the next build comes is the natural sequel to what the last one did,
  // so the schedule sentence lives here rather than on the pill -- there is
  // room for a sentence in a 360px panel and none on a chip.
  const next = nextBuildLine(state.runs, state.connectors || [],
    state.sourcePollIntervalSeconds || 0);
  if (!run) {
    box.innerHTML = `<div class="empty">${pagesNoRuns() ? outsideQueueHTML() : "No builds yet."}</div>
      <div class="run-pop-next">${esc(next)}</div>
      <div class="run-pop-foot"><span></span><a href="#/ingest">Open Ingest →</a></div>`;
    return;
  }
  const total = run.unitsTotal || 0, done = run.unitsDone || 0;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const items = run.status === "running" ? state.runUnits : [];
  const dotFor = (s) => s === "running" ? "u-running"
    : s === "failed" ? "u-failed"
    : (s === "pending" || s === "deferred") ? "" : "u-done";
  const shown = items.filter((it) => it.status !== "pending").slice(0, 6);
  const queued = items.length - shown.length;

  box.innerHTML = `
    <div class="run-pop-head">
      <strong>Run ${esc((run.id || "").slice(0, 7))}</strong>
      <span class="mono">${esc(run.trigger || "manual")}${run.ref ? ` · ${esc(run.ref)}` : ""}</span>
    </div>
    ${total ? `<div class="run-pop-bar"><div class="run-pop-fill"></div></div>` : ""}
    <div class="run-pop-units">
      ${shown.map((it) => {
        const s = unitSource(it.key);
        const right = it.status === "running" ? "writing…"
          : it.status === "failed" ? "failed"
          : it.costUsd > 0 ? `$${Number(it.costUsd).toFixed(2)}` : "done";
        return `<div class="run-pop-unit">
          <span class="unit-dot ${dotFor(it.status)}" aria-hidden="true"></span>
          <span class="mono">${esc(s.name || it.key)}</span>
          <span class="when">${esc(right)}</span>
        </div>`;
      }).join("")}
      ${queued > 0 ? `<div class="run-pop-unit">
        <span class="unit-dot" aria-hidden="true"></span>
        <span class="mono">${queued} queued</span></div>` : ""}
      ${!shown.length && !queued ? `<div class="run-pop-unit">
        <span class="unit-dot ${dotFor(run.status)}" aria-hidden="true"></span>
        <span class="mono">${esc(runOutcome(run))}</span></div>` : ""}
    </div>
    <div class="run-pop-next">${esc(next)}</div>
    <div class="run-pop-foot">
      <span>${(() => {
        // A run's own costUsd is written when it ends, so mid-flight it reads
        // zero while the units beneath it are already reporting spend. Sum the
        // units while it moves, and read the settled figure once it stops.
        const spent = run.status === "running"
          ? items.reduce((n, it) => n + (Number(it.costUsd) || 0), 0)
          : Number(run.costUsd) || 0;
        if (spent <= 0) return "No cost yet";
        return `$${spent.toFixed(2)}${run.status === "running" ? " so far" : " spent"}`;
      })()}</span>
      <a href="#/ingest">Open Ingest →</a>
    </div>`;
  const fill = box.querySelector(".run-pop-fill");
  if (fill) fill.style.width = `${pct}%`;
}

// outsideQueueHTML is the popover's account of a bench with pages and no runs:
// where the pages came from and when, which the pill has no room to say.
function outsideQueueHTML() {
  const n = state.pages.length, written = lastWritten();
  const pages = `This bench's ${n} page${n === 1 ? "" : "s"}`;
  return `Nothing has run through the queue. ${written
    ? `${pages} ${n === 1 ? "was" : "were"} last written ${timeTag(written)}, outside it`
    : `${pages} ${n === 1 ? "was" : "were"} written outside it, and ${n === 1 ? "its date is" : "their dates are"} unknown`}
    — for example by <span class="mono">kiln build</span> from the CLI.`;
}

function toggleRunPop() {
  if (closeRunPop()) return;
  runPopOpen = true;
  renderRunPop();
  $("run-pop").hidden = false;
  $("run-pill").setAttribute("aria-expanded", "true");
}

// adoptRunFeed publishes a feed the top bar can draw from. It also republishes
// state.refs, which is what every freshness dot on screen is measured against,
// so a build landing re-dates the tree without a reload.
//
// Separate from the fetch so the Ingest view's own 5s poll can hand over what
// it just read: that poll and this one want the same two calls, and making
// them twice per tick would double the traffic of a page whose whole job is to
// be watched while a build runs.
function adoptRunFeed(runs, activeUnits) {
  state.runs = runs;
  state.runsFor = state.workspace;
  // Newest first, deduplicated: the position of a page's ref in this list is
  // how many builds it is behind.
  state.refs = [...new Set(runs.map((r) => r.ref).filter(Boolean))];
  state.runUnits = activeUnits;
  renderRunPill();
  if (runPopOpen) renderRunPop();
}

async function refreshRunState() {
  const ws = state.workspace;
  try {
    const { runs, activeUnits } = await fetchRunFeed(encodeURIComponent(ws));
    if (ws !== state.workspace) return; // raced a bench switch
    state.runsUnavailable = false;
    adoptRunFeed(runs, activeUnits);
  } catch (err) {
    // The run routes are unmounted on a read-only deployment, which answers
    // 404. That is not an error to paint: the pill simply has nothing to say,
    // and hides. Any other failure is transient and keeps the pill as it was
    // told last, so a blip cannot make a bench claim it was never built.
    // A failure before this bench's feed was ever read leaves nothing true to
    // say either -- state.runs would still be the previous bench's -- so the
    // pill hides until a read succeeds.
    if (ws !== state.workspace) return;
    if (err?.status === 404 || state.runsFor !== ws) {
      state.runsUnavailable = true;
      adoptRunFeed([], []);
    }
  }
}

// The pill polls only while something is moving; a settled bench costs nothing.
let runPollTimer = null;
function armRunPoll() {
  clearTimeout(runPollTimer);
  if (!activeRun()) return;
  runPollTimer = setTimeout(async () => {
    await refreshRunState();
    armRunPoll();
  }, 5000);
}

// ---- live content -----------------------------------------------------------
let pollTimer = null, knownRevision = null, revToast = null;

function updateReviewsBadge(count) {
  const b = $("reviews-badge");
  b.hidden = count <= 0;
  b.textContent = count > 0 ? String(count) : "";
  b.setAttribute("aria-label", `${count} open review${count === 1 ? "" : "s"}`);
}

async function refreshReviewsBadge() {
  try {
    // Rides the revision-keyed etagCache: idle ticks are 304s.
    const open = await api(`/workspaces/${encodeURIComponent(state.workspace)}/reviews?status=open`);
    updateReviewsBadge(open.length);
  } catch { /* decoration; the next tick retries */ }
}

async function pollTick() {
  const ws = state.workspace;
  let w;
  try {
    // Deliberately un-cached: the workspace summary route sets no ETag, so
    // every tick is a real ~120-byte 200. The comparison is on the revision
    // FIELD, never on status codes, so a future server-side ETag stays safe.
    w = await api(`/workspaces/${encodeURIComponent(ws)}`);
  } catch (err) {
    if (err.handled) clearInterval(pollTimer); // 401: token form is up, stop
    return;
  }
  if (ws !== state.workspace) return; // raced a workspace switch

  refreshReviewsBadge();
  // A build can start from a webhook, the CLI, or another tab. The 5s run poll
  // only runs while this tab already knows one is live, so the slow tick is
  // what notices a build that began while nobody was looking.
  if (!activeRun()) refreshRunState().then(armRunPoll);
  // Age the visible relative timestamps while we are here.
  for (const t of document.querySelectorAll("time[datetime]")) {
    t.textContent = relTime(t.getAttribute("datetime"));
  }

  if (knownRevision === null) { knownRevision = w.revision; return; }
  if (w.revision !== knownRevision && !revToast) {
    revToast = toast("Wiki updated — new content is available", {
      sticky: true, action: "Refresh",
      onAction: () => {
        revToast = null;
        knownRevision = null;
        // loadWorkspace re-routes the current view; the revision-keyed server
        // ETags make the cache self-invalidating, and nothing is reloaded, so
        // unsaved steering text survives until the user opts in.
        loadWorkspace(state.workspace);
      },
    });
  }
}

// liftDeck takes the standfirst out of the body: one sentence saying what the
// page is. Pages carry no summary field, so it is lifted from the prose -- the
// first sentence of a generated page is written to be exactly this -- and then
// dropped from the body, which would otherwise repeat it a line later. Nothing
// is invented: a page that opens with a list, a table, a quote or a sentence
// too long to be a standfirst has no deck, and its body is left as written.
//
// Returns {deck, rest, cites}: the deck as plain text (the caller escapes it),
// the body to render, and the refs the deck's own citations named.
function liftDeck(body) {
  const none = { deck: "", rest: body || "", cites: [] };
  const src = String(body || "").replace(/^﻿?\s*---\n[\s\S]*?\n---\n/, "");
  const lines = src.split("\n");
  // Leading headings stay in the body; the deck comes from the first prose.
  const heads = [];
  let i = 0;
  while (i < lines.length && (!lines[i].trim() || /^#{1,6}\s+/.test(lines[i]))) {
    if (lines[i].trim()) heads.push(i);
    i++;
  }
  if (i >= lines.length || deckBlockStart(lines[i])) return none;
  let j = i + 1;
  while (j < lines.length && lines[j].trim() && !deckBlockStart(lines[j])) j++;

  // One space per run of whitespace, as renderMarkdown joins a paragraph: a
  // hard wrap can fall inside a wikilink alias or a citation, and the
  // patterns below read a paragraph, not its line breaks.
  const para = lines.slice(i, j).join(" ").replace(/\s+/g, " ").trim();
  const end = sentenceEnd(para);
  if (end < 0) return none;
  const { text, cites } = flattenDeck(para.slice(0, end));
  if (text.length < 20 || text.length > 220) return none;

  const left = para.slice(end).trim();
  const out = [...lines.slice(0, i), ...(left ? [left] : []), ...lines.slice(j)];
  // A heading whose only prose was the deck now introduces nothing: it is
  // followed by a heading of its own rank or higher, or by the end.
  if (!left) {
    for (let k = heads.length - 1; k >= 0; k--) {
      const h = heads[k];
      const level = lines[h].match(/^#+/)[0].length;
      let n = h + 1;
      while (n < out.length && !out[n].trim()) n++;
      const next = n < out.length ? out[n].match(/^(#{1,6})\s+/) : null;
      if (n >= out.length || (next && next[1].length <= level)) out.splice(h, 1);
    }
  }
  return { deck: text, rest: out.join("\n"), cites };
}

// deckBlockStart is a line that renderMarkdown would not set as prose: a deck
// is never lifted out of one, and a paragraph ends at one.
const deckBlockStart = (line) =>
  /^#{1,6}\s+/.test(line) || /^\s*(```|>|\||[-*]\s|\d+\.\s)/.test(line)
  || /^\s*(---+|\*\*\*+)\s*$/.test(line) || /^!\[[^\]]*\]\([^)\s]+\)$/.test(line.trim());

const DECK_ABBR = /[\s(](?:e\.g|i\.e|etc|vs|cf|al|Dr|Mr|Mrs|Ms|Jr|Sr|St|Inc|Ltd|Co|No|Fig|U\.S|U\.K)$/;

// sentenceEnd finds where the paragraph's first sentence ends, or -1. A full
// stop counts only outside citations, code, links and wikilinks (".md" is not
// the end of anything), not after a common abbreviation, and not before a
// lowercase word. A citation group right after the stop belongs to the
// sentence it cites. A sentence too long to be a deck is not looked for.
function sentenceEnd(para) {
  const groups = findCites(para);
  const guarded = groups.map((g) => [g.start, g.end]);
  for (const re of [/`[^`\n]*`/g, /\[\[[^\]\n]{0,300}\]\]/g, /!?\[[^\]\n]{0,300}\]\([^)\s]{0,300}\)/g]) {
    for (const m of para.matchAll(re)) guarded.push([m.index, m.index + m[0].length]);
  }
  // Scanned with one pointer over the spans in start order, so a paragraph of
  // thousands of citations costs a sort, not a search per full stop.
  guarded.sort((x, y) => x[0] - y[0]);
  let g = 0, reach = -1; // reach: the furthest end among spans started so far
  const limit = Math.min(para.length, 2000);
  for (let k = 0; k < limit; k++) {
    while (g < guarded.length && guarded[g][0] <= k) reach = Math.max(reach, guarded[g++][1]);
    const c = para[k];
    if (c !== "." && c !== "!" && c !== "?") continue;
    if (k < reach) continue;
    let e = k + 1;
    while (e < para.length && "\"'”’*_)]".includes(para[e])) e++;
    if (e < para.length && !/\s/.test(para[e])) continue;
    if (c === "." && DECK_ABBR.test(k >= 9 ? para.slice(k - 9, k) : ` ${para.slice(0, k)}`)) continue;
    let n = e;
    while (n < para.length && /\s/.test(para[n])) n++;
    if (n < para.length && /[a-z]/.test(para[n])) continue;
    const next = groups.find((x) => x.start === n);
    return next ? next.end : e;
  }
  return -1;
}

// flattenDeck turns the lifted sentence into plain text: citations out (their
// refs returned, so the file still counts as cited), links and wikilinks to
// their labels -- an unaliased wikilink to its target's title -- and emphasis
// marks dropped. Hyphens and dashes are words here and stay.
function flattenDeck(sentence) {
  const cites = [];
  let text = "", from = 0;
  for (const g of findCites(sentence)) {
    text += sentence.slice(from, g.start).trimEnd();
    cites.push(...g.refs);
    from = g.end;
  }
  text += sentence.slice(from);
  text = text
    // A code span that is wholly a citation goes the same way.
    .replace(/\s?`([^`\n]{1,300})`/g, (m, body) => {
      const refs = parseCites(body);
      if (!refs) return m;
      cites.push(...refs);
      return "";
    })
    .replace(/!\[([^\]\n]{0,300})\]\([^)\s]{0,300}\)/g, (_, alt) => alt)
    .replace(/\[\[([^\]|\n]{1,300})(?:\|([^\]\n]{1,300}))?\]\]/g, (_, t, a) => {
      if (a) return a;
      const slug = wikiSlug(t);
      return state.slugs.has(slug) ? titleOf(slug) || slug : slug;
    })
    .replace(/\[([^\]\n]{1,300})\]\([^)\s]{0,300}\)/g, (_, label) => label)
    .replace(/\*\*|~~|[`*]/g, "")
    .replace(/\s+/g, " ")
    .replace(/ ([.,;:!?])/g, (_, p) => p)
    .trim();
  return { text, cites };
}

async function showPage(slug) {
  const view = beginView(slug, null, slug);
  try {
    const p = await api(`/workspaces/${encodeURIComponent(state.workspace)}/pages/${encodeURIComponent(slug)}`);

    // Backlinks and corrections degrade to absent panels on failure; null
    // means "unavailable", [] means "genuinely none" -- different renders.
    const [backlinks, corrections] = await Promise.all([
      api(`/workspaces/${encodeURIComponent(state.workspace)}/backlinks/${encodeURIComponent(p.slug)}`).catch(() => null),
      api(`/workspaces/${encodeURIComponent(state.workspace)}/corrections/${encodeURIComponent(p.slug)}`).catch(() => null),
    ]);
    if (!view.current()) return;

    setTitle(p.title || p.slug);
    rememberRecent(p.slug);

    const fresh = freshnessOf(p);
    const { deck, rest, cites: deckCites } = liftDeck(p.body);
    // The body renders first so its markers number in reading order; the
    // deck's citations are listed after, unnumbered, since it draws none.
    const cites = newCites();
    const bodyHTML = renderMarkdown(rest, autoHeadingOffset(rest), cites);
    for (const r of deckCites) noteCite(cites, r.path, r.ranges, false);

    if (!view.done(`<div class="reader">
      <article>
        <div class="crumb">
          <span class="mono">${esc(p.type)}</span><span>/</span><span>${esc(p.title || p.slug)}</span>
        </div>
        <h1>${esc(p.title || p.slug)}</h1>
        ${deck ? `<p class="deck">${esc(deck)}</p>` : ""}
        <div class="meta">
          ${fresh === FRESH_UNKNOWN ? "" : `<span class="fresh-chip f-${fresh.key}">
            <span class="dot dot-6 f-${fresh.key}" aria-hidden="true"></span>${esc(fresh.word)}${fresh.why ? ` · ${esc(fresh.why)}` : ""}</span>`}
          ${(p.tags || []).map((t) => `<span class="chip">${esc(t)}</span>`).join("")}
          ${p.updated ? `<span class="meta-when">written ${timeTag(p.updated)}</span>` : ""}
        </div>
        <div class="prose">${bodyHTML}</div>
        ${pagerFor(p)}
      </article>
      <div class="context-rail">
        <div id="toc-box" hidden>
          <div class="group-label">Contents</div>
          <div class="rail-rows" id="toc-rows"></div>
        </div>
        ${provenancePanel(p, cites)}
        ${backlinks === null ? "" : `<div>
          <div class="group-label">Linked from · ${backlinks.length}</div>
          ${backlinks.length
            ? `<div class="rail-rows">${backlinks.map((b) =>
                `<a href="#/page/${encodeURIComponent(b.slug)}">${esc(b.title || b.slug)}</a>`).join("")}</div>`
            : `<div class="hint">No pages link here yet.</div>`}
        </div>`}
        ${correctionsPanel(corrections)}
        ${deletePanel(p)}
      </div>
    </div>`)) return;

    buildTOC();
    wireCorrections(p.slug);
    wirePageDelete(p.slug);
  } catch (err) {
    if (err.handled || !view.current()) return;
    // A page that is not there is a dead end only if the view makes it one.
    // Anything else -- the server down, a 500 -- is a failure to ask, and
    // Reload is the honest offer.
    if (err.status === 404) {
      setTitle("Page not found");
      view.done(missingPageHTML(slug));
      return;
    }
    if (view.done(banner({ message: `Could not load that page: ${err.message}` }, true))) wireBannerRetry();
  }
}

// provenancePanel lists where the page came from: the ref it was written from,
// then every file it cites, numbered as its markers are, then any file its
// frontmatter declares that the prose never cites. Most generated pages
// declare nothing, so the cited files are often the whole list.
function provenancePanel(p, cites) {
  const declared = p.sources || [];
  const cited = [
    ...cites.files.filter((f) => f.num).sort((a, b) => a.num - b.num),
    ...cites.files.filter((f) => !f.num),
  ];
  // A declared file is already listed when it is cited by its full path, or
  // by its bare name when that name is unique among the declared files.
  const byName = (s) => citeKey(s).split("/").pop();
  const nameCount = new Map();
  for (const s of declared) nameCount.set(byName(s), (nameCount.get(byName(s)) || 0) + 1);
  const citedKeys = new Set(cited.map((f) => f.key));
  const uncited = declared.filter((s) => !citedKeys.has(citeKey(s))
    && !(nameCount.get(byName(s)) === 1 && citedKeys.has(byName(s))));

  const lines = (rs) => rs.length > 4
    ? `lines ${rs.slice(0, 4).join(", ")} +${rs.length - 4} more`
    : `line${rs.length === 1 && !rs[0].includes("–") ? "" : "s"} ${rs.join(", ")}`;
  const rows = [
    ...cited.map((f) => `<li>${f.num
      ? `<span class="cite-num"><span class="sr-only">Source </span>${f.num}</span>`
      : `<span class="cite-num"></span>`}<span class="mono">${esc(f.path)}</span>${
      f.ranges.length ? `<span class="cite-lines">${esc(lines(f.ranges))}</span>` : ""}</li>`),
    ...uncited.map((s) => `<li><span class="cite-num"></span><span class="mono">${esc(s)}</span></li>`),
  ];
  if (!rows.length && !p.builtAtRef) return "";
  // Past eight rows the rest fold away; a page citing thirty files would
  // otherwise push corrections and backlinks off the bottom of the rail.
  const shown = rows.slice(0, 8), more = rows.slice(8);
  return `<div>
    <div class="group-label">Provenance</div>
    <div class="prov">
      ${p.builtAtRef ? `<div class="prov-row"><span>Written from</span><span class="mono">${esc(p.builtAtRef)}</span></div>` : ""}
      ${rows.length ? `<div class="prov-row"><span>Sources</span><span>${rows.length} file${rows.length === 1 ? "" : "s"}</span></div>
        <ul class="prov-cites">${shown.join("")}</ul>` : ""}
      ${more.length ? `<details class="prov-more"><summary>Show ${more.length} more</summary>
        <ul class="prov-cites">${more.join("")}</ul></details>` : ""}
    </div>
  </div>`;
}

// missingPageHTML answers a hash naming no page with somewhere to go: a
// search for what the slug says, the titles nearest to it, and the index. The
// slug came from the address bar, so it is escaped wherever it lands.
function missingPageHTML(slug) {
  const query = slug.replace(/[-_]+/g, " ").trim() || slug;
  const near = nearestPages(slug, 5);
  return `<h1>Page not found</h1>
    <div class="prose">
      <p>Nothing in this bench is called <span class="mono">${esc(slug)}</span>. It may have
        been renamed, deleted, or not written yet.</p>
      <p><a href="#/search/${encodeURIComponent(query)}">Search every page for “${esc(query)}”</a>
        · <a href="#/index">Browse the Index</a></p>
    </div>
    <div class="sec-head"><div class="group-label">Similar titles</div></div>
    ${near.length
      ? `<ul class="missing-near">${near.map((p) =>
          `<li><a href="#/page/${encodeURIComponent(p.slug)}">${esc(p.title || p.slug)}</a></li>`).join("")}</ul>`
      : `<div class="empty">No similar titles.</div>`}`;
}

// nearestPages ranks pages by how much of the missing slug their slug or title
// shares: whole words first (a word counts when one is a prefix of the other,
// so "acquisition" finds "acquisitions"), then a loose match on the title, then
// a shared slug prefix. Anything sharing nothing is not offered.
//
// The slug comes from the address bar, so it is cut down before the work
// scales with it: eighty characters and eight words are plenty to rank by.
function nearestPages(slug, limit) {
  slug = slug.slice(0, 80);
  const words = (s) => String(s || "").toLowerCase().split(/[-_/.\s]+/).filter((w) => w.length > 1);
  const want = words(slug).slice(0, 8);
  const lower = slug.toLowerCase();
  const scored = [];
  for (const p of state.pages) {
    const have = [...words(p.slug), ...words(p.title)];
    let score = 0;
    for (const w of want) {
      if (have.some((h) => h.startsWith(w) || w.startsWith(h))) score += 10;
    }
    if (slug.length <= 64 && fuzzy(slug.replace(/[-_]+/g, " "), p.title || p.slug)) score += 3;
    let common = 0;
    while (common < lower.length && lower[common] === p.slug[common]) common++;
    if (common >= 3) score += Math.min(common, 12) / 4;
    if (score > 0) scored.push({ p, score });
  }
  return scored.sort((a, b) => b.score - a.score || byTitle(a.p, b.p))
    .slice(0, limit).map((x) => x.p);
}

// correctionsPanel renders pinned corrections and the form to add one. Pages
// are never hand-edited -- regeneration would clobber the edit -- so this is
// the sanctioned way to teach the wiki something it got wrong.
function correctionsPanel(corrections) {
  if (corrections === null) return ""; // endpoint unavailable
  const items = corrections.map((c) => `
    <div class="correction ${c.active ? "" : "inactive"}">${esc(c.body)}<div class="tools">${
      c.created ? `pinned ${esc(relTime(c.created))} · ` : ""}<button class="linkish" data-correction="${esc(c.id)}" data-active="${!c.active}">${
      c.active ? "deactivate" : "reactivate"}</button></div>
    </div>`).join("");
  return `
    <div>
      <div class="group-label">Corrections · ${corrections.length}</div>
      ${items}
      <button class="pin-open" id="correction-open">+ Pin a correction</button>
      <div class="pin-form" id="correction-form" hidden>
        <label class="sr-only" for="correction-body">New correction</label>
        <textarea id="correction-body" rows="3"
          placeholder="What should the wiki know about this page?"></textarea>
        <button class="btn" id="correction-pin">Pin correction</button>
        <p class="hint">Pages are never hand-edited — a rebuild would clobber the
          edit — so a correction is how you teach the wiki something it got wrong.
          It applies from the next rebuild.</p>
        <span class="hint" id="correction-note" role="status"></span>
      </div>
    </div>`;
}

// publishPanel configures mirroring the wiki into a git repository.
//
// The copy leads with the property that surprises people: the repository is a
// mirror, rewritten from kiln on every build, so anything edited there is lost.
// Someone who discovers that by having a hand edit vanish has been failed by
// this panel.
function publishPanel(publish) {
  if (!publish) return ""; // not permitted, or the route is unavailable
  const t = publish.configured ? publish : null;

  const status = !t ? "" : `
    <div class="prov">
      ${t.lastError
        ? `<div class="prov-row"><span>Last attempt</span><span class="error">${esc(t.lastError)}</span></div>`
        : ""}
      ${t.lastPublished
        ? `<div class="prov-row"><span>Last published</span><span>${esc(relTime(t.lastPublished))}</span></div>`
        : `<div class="prov-row"><span>Last published</span><span>never</span></div>`}
      ${t.lastCommit
        ? `<div class="prov-row"><span>Commit</span><span class="mono">${esc(t.lastCommit.slice(0, 9))}</span></div>`
        : ""}
      <div class="prov-row"><span>Authenticated</span><span>${t.authenticated ? "yes" : "no credential"}</span></div>
    </div>`;

  return `
    <div class="sec-head"><div class="group-label">Publish to a repository</div></div>
    <p class="hint">Mirrors this wiki into a git repository after every successful
      build, so it can be read on GitHub, reviewed in a pull request and diffed
      between builds. <strong>The repository is a mirror</strong> — each push
      rewrites the published files from kiln, so edits made there are replaced
      rather than merged.</p>
    ${status}
    <div class="row">
      <label class="sr-only" for="publish-repo">Repository URL</label>
      <input id="publish-repo" placeholder="https://github.com/owner/repo.git"
             autocomplete="off" spellcheck="false" value="${esc(t?.repo || "")}">
    </div>
    <div class="row">
      <label class="sr-only" for="publish-branch">Branch</label>
      <input id="publish-branch" placeholder="branch (default main)"
             autocomplete="off" spellcheck="false" value="${esc(t?.branch || "")}">
      <label class="sr-only" for="publish-prefix">Subdirectory</label>
      <input id="publish-prefix" placeholder="subdirectory (optional, e.g. wiki)"
             autocomplete="off" spellcheck="false" value="${esc(t?.pathPrefix || "")}">
    </div>
    <div class="row">
      <label class="sr-only" for="publish-credential">Credential id</label>
      <input id="publish-credential" placeholder="credential id (a git_pat that can push)"
             autocomplete="off" spellcheck="false" value="${esc(t?.credentialId || "")}">
      <button class="btn" id="publish-save">${t ? "Update" : "Configure"}</button>
      ${t ? `<button class="btn quiet" id="publish-remove">Stop publishing</button>` : ""}
    </div>
    <div id="publish-note" class="hint" role="status"></div>`;
}

function wirePublish() {
  const note = (msg, isErr) => {
    const el = $("publish-note");
    if (el) { el.textContent = msg; el.classList.toggle("error", Boolean(isErr)); }
  };
  const save = $("publish-save");
  if (save) once(save, async () => {
    const repo = ($("publish-repo")?.value || "").trim();
    if (!repo) { note("A repository URL is required.", true); return; }
    try {
      const out = await api(`/workspaces/${encodeURIComponent(state.workspace)}/publish`, {
        method: "PUT",
        body: {
          repo,
          branch: ($("publish-branch")?.value || "").trim(),
          pathPrefix: ($("publish-prefix")?.value || "").trim(),
          credentialId: ($("publish-credential")?.value || "").trim(),
        },
      });
      toast(out?.note || "Publishing configured — the next build mirrors the wiki");
      showBench();
    } catch (err) {
      if (!err.handled) note(err.message, true);
    }
  });

  const remove = $("publish-remove");
  if (remove) once(remove, async () => {
    if (!armButton(remove, "stop publishing")) return;
    try {
      const out = await api(`/workspaces/${encodeURIComponent(state.workspace)}/publish`,
        { method: "DELETE" });
      toast(out?.note || "Publishing stopped");
      showBench();
    } catch (err) {
      if (!err.handled) note(err.message, true);
    }
  });
}

// deletePanel offers to remove the page for good.
//
// The wording carries the whole point. Everything else a build touches comes
// back on the next run, so someone who has watched a page reappear has every
// reason to assume this one will too -- the panel has to say, before they
// click, that this one will not.
function deletePanel(p) {
  return `
    <div class="danger-panel">
      <div class="group-label">Delete this page</div>
      <p class="hint">Removes <strong>${esc(p.title || p.slug)}</strong> and keeps it
        removed: future builds are told not to write it again. Reversible from
        Deleted pages.</p>
      <label class="sr-only" for="page-delete-reason">Why are you deleting this page?</label>
      <input id="page-delete-reason" placeholder="why (optional — the wiki is told)"
             autocomplete="off">
      <button class="btn quiet" id="page-delete">Delete page</button>
      <div id="page-delete-note" class="hint" role="status"></div>
    </div>`;
}

// refreshPages reloads the page set the sidebar, the index and every wikilink
// resolve against.
//
// Needed because deleting a page changes what exists, and state.pages is
// otherwise only loaded on a bench switch: without this the page vanishes from
// the server and lingers in the rail until the next reload, which reads as the
// delete having half-worked.
async function refreshPages() {
  state.pages = await loadAllPages(state.workspace);
  state.slugs = new Set(state.pages.map((p) => p.slug));
  renderTree(lastActiveSlug);
  renderRunPill(); // the last page gone turns "written outside the queue" into "no builds"
}

function wirePageDelete(slug) {
  const btn = $("page-delete");
  if (!btn) return;
  once(btn, async () => {
    // Armed rather than confirmed through a dialog, matching how the source
    // rows behave: one deliberate second click, no modal to dismiss.
    if (!armButton(btn, "delete permanently")) return;
    try {
      const reason = ($("page-delete-reason")?.value || "").trim();
      await api(`/workspaces/${encodeURIComponent(state.workspace)}/pages/${encodeURIComponent(slug)}`,
        { method: "DELETE", body: reason ? { reason } : {} });
      await refreshPages();
      toast("Page deleted — future builds will not write it again");
      // The page just read is gone, so there is nowhere to stay: the index is
      // where its deletion is now recorded.
      if (location.hash === `#/page/${encodeURIComponent(slug)}`) {
        location.hash = "#/index";
      } else {
        showIndex();
      }
    } catch (err) {
      const el = $("page-delete-note");
      if (!err.handled && el) { el.textContent = err.message; el.classList.add("error"); }
    }
  });
}

// once guards a button against double submission: disabled while in flight.
const once = (btn, fn) => btn.addEventListener("click", async () => {
  if (btn.disabled) return;
  btn.disabled = true;
  try { await fn(); } finally { btn.disabled = false; }
});

function wireCorrections(slug) {
  const note = (msg, isErr) => {
    const el = $("correction-note");
    if (el) { el.textContent = msg; el.classList.toggle("error", Boolean(isErr)); }
  };
  // The form expands in place rather than standing open: on a page with no
  // correction to make, an empty textarea in the rail is furniture.
  const open = $("correction-open");
  if (open) open.addEventListener("click", () => {
    open.hidden = true;
    $("correction-form").hidden = false;
    $("correction-body").focus();
  });
  const pin = $("correction-pin");
  if (pin) once(pin, async () => {
    const body = $("correction-body").value.trim();
    if (!body) return;
    try {
      await api(`/workspaces/${encodeURIComponent(state.workspace)}/corrections/${encodeURIComponent(slug)}`,
        { method: "POST", body: { body } });
      toast("Correction pinned — applies from the next rebuild");
      showPage(slug);
    } catch (err) {
      if (!err.handled) note(err.message, true);
    }
  });
  for (const b of document.querySelectorAll("[data-correction]")) {
    once(b, async () => {
      try {
        await api(`/workspaces/${encodeURIComponent(state.workspace)}/correction/${encodeURIComponent(b.dataset.correction)}`,
          { method: "PATCH", body: { active: b.dataset.active === "true" } });
        showPage(slug);
      } catch (err) {
        if (!err.handled) note(err.message, true);
      }
    });
  }
}

// ---- overview ---------------------------------------------------------------
// The overview is a generated artifact (markdown rendered from frontmatter), and
// it stays one: the stat strip and the freshness bars are computed here from the
// page summaries the rail has already loaded, and the artifact's prose is
// rendered below them.
// The generated overview carries two derived lists -- what the bench was
// compiled from, and how many pages of each type came out. As markdown they
// are bullets, which is right for the agents that read the artifact over MCP
// and wrong for this page, where every other count is already a card and these
// two sat underneath as a plain list in prose.
//
// So they are lifted out and rendered as cards, and the prose keeps what only
// prose can carry: the lede, the agent's findings, and the entry points. The
// artifact itself is untouched -- the split happens here, on the way to the
// screen, rather than by asking the generator to emit markup.
//
// Headings are matched exactly as BuildOverview writes them. A section that is
// missing (a bench with no sources yet writes no "reads" list at all) simply
// yields nothing, and anything unrecognized stays in the prose where it was.
const OVERVIEW_CARD_SECTIONS = { "What this bench reads": "reads", "Contents": "contents" };

function splitOverview(md) {
  const out = { reads: [], contents: [], rest: [] };
  let bucket = null;
  for (const line of String(md || "").split("\n")) {
    const heading = /^##\s+(.*?)\s*$/.exec(line);
    if (heading) {
      bucket = OVERVIEW_CARD_SECTIONS[heading[1]] || null;
      if (bucket) continue;
    }
    if (!bucket) { out.rest.push(line); continue; }
    // "25 pages:" is the Contents section's own preamble, not an item.
    const item = /^-\s+(\d[\d,]*)\s+(.+?)\s*$/.exec(line);
    if (item) out[bucket].push({ n: item[1], noun: item[2] });
    else if (line.trim() && !/:$/.test(line.trim())) { bucket = null; out.rest.push(line); }
  }
  out.rest = out.rest.join("\n");
  return out;
}

// statGrid caps the column count at four: past that the cards are narrower than
// the numbers they hold, and the grid classes only go that far anyway. The
// floor of two is for the bench with a single source, whose one card otherwise
// stretched the full width of the column with a "1" adrift in the middle of it.
const statGrid = (items) => `<div class="stats n${Math.min(Math.max(items.length, 2), 4)}">
  ${items.map((it) => `<div class="stat">
    <div class="stat-label">${esc(it.noun)}</div>
    <div class="stat-value">${esc(it.n)}</div>
  </div>`).join("")}</div>`;

async function showOverview() {
  const view = beginView("Overview", "overview");
  const ws = encodeURIComponent(state.workspace);
  try {
    const [artifact, open] = await Promise.all([
      api(`/workspaces/${ws}/overview`).catch(() => ({ body: "" })),
      api(`/workspaces/${ws}/reviews?status=open`).catch(() => null),
    ]);
    if (!view.current()) return;

    const bench = currentBench();
    const total = state.pages.length;
    const fresh = state.pages.filter((p) => freshnessOf(p).key === "fired").length;
    const cooling = state.pages.filter((p) => freshnessOf(p).key === "cooling").length;
    const known = Boolean(state.refs.length);

    // Clusters are the page types: the grouping the tree, the index and the
    // graph legend already use, so a reader meets one taxonomy, not two.
    const byType = {};
    for (const p of state.pages) (byType[p.type] ||= []).push(p);
    const clusters = TYPE_ORDER.filter((t) => byType[t]).map((t) => {
      const group = byType[t];
      const f = group.filter((p) => freshnessOf(p).key === "fired").length;
      const c = group.filter((p) => freshnessOf(p).key === "cooling").length;
      return { t, n: group.length, f, c };
    });

    // Newest first. `updated` is a calendar day, so ties are common; the title
    // order breaks them the same way the tree does.
    const recent = state.pages.filter((p) => p.updated).slice()
      .sort((a, b) => (b.updated || "").localeCompare(a.updated || "") || byTitle(a, b))
      .slice(0, 6);

    const stat = (label, value, note) => `<div class="stat">
      <div class="stat-label">${esc(label)}</div>
      <div class="stat-value">${esc(value)}</div>
      <div class="stat-note">${esc(note)}</div>
    </div>`;

    const derived = splitOverview(artifact.body);

    if (!view.done(`
      <h1>${esc(bench?.name || "Overview")}</h1>
      <p class="overview-deck">A compiled wiki, kept current as its sources change.</p>
      <div class="stats ${known ? "n3" : "n2"}">
        ${stat("Pages", String(total), `across ${clusters.length} type${clusters.length === 1 ? "" : "s"}`)}
        ${known ? stat("Fresh", `${total ? Math.round((fresh / total) * 100) : 0}%`,
          `${fresh} written from the current build`) : ""}
        ${stat("Open questions", open === null ? "—" : String(open.length),
          open === null ? "reviews unavailable" : "waiting for a decision in Reviews")}
      </div>

      ${derived.reads.length ? `
        <div class="sec-head"><div class="group-label">What this bench reads</div></div>
        ${statGrid(derived.reads)}` : ""}

      ${derived.contents.length ? `
        <div class="sec-head"><div class="group-label">Contents</div></div>
        ${statGrid(derived.contents)}` : ""}

      ${known && clusters.length ? `
        <div class="sec-head"><div class="group-label">Freshness by cluster</div></div>
        <div class="card pad cluster-rows">
          ${clusters.map((c) => `<div class="cluster">
            <span class="cluster-name">${esc(TYPE_LABELS[c.t] || c.t)}</span>
            <div class="bar">
              <span class="fill-ember" data-w="${Math.round(c.f / c.n * 100)}"></span>
              <span class="fill-soft" data-w="${Math.round(c.c / c.n * 100)}"></span>
            </div>
            <span class="cluster-note">${c.c ? `${c.c} page${c.c === 1 ? "" : "s"} cooling`
              : `all ${c.n} current`}</span>
          </div>`).join("")}
        </div>
        <p class="hint">${cooling} page${cooling === 1 ? "" : "s"} across the bench
          ${cooling === 1 ? "is" : "are"} behind the newest build.</p>` : ""}

      ${recent.length ? `
        <div class="sec-head"><div class="group-label">Recently rewritten</div></div>
        <div class="recent-rows">
          ${recent.map((p) => `<a class="recent-row" href="#/page/${encodeURIComponent(p.slug)}">
            ${freshDot(p, " dot-6")}
            <strong>${esc(p.title || p.slug)}</strong>
            <span class="why">${p.builtAtRef ? `written from ${esc(p.builtAtRef)}` : esc(p.type)}</span>
            <span class="when">${esc(relTime(p.updated))}</span>
          </a>`).join("")}
        </div>` : ""}

      ${derived.rest.trim()
        // The artifact opens with its own "# Overview", which would be a second
        // <h1> under the bench name above. Shifted down one, it becomes the
        // heading of the generated prose section, which is what it now is.
        ? `<div class="prose">${renderMarkdown(derived.rest, 1)}</div>` : ""}`)) return;
    sizeBars($("main"));
  } catch (err) {
    if (!err.handled) view.done(banner(err));
  }
}

// showIndex is the whole corpus grouped by type. The dot is freshness, and the
// sub-line says so -- the colour is never the only thing carrying it.
async function showIndex() {
  const view = beginView("Index", "index");
  const byType = {};
  for (const p of state.pages) (byType[p.type] ||= []).push(p);
  const types = TYPE_ORDER.filter((t) => byType[t]);

  // Deletions live at the foot of the index rather than in a view of their
  // own. A deleted page is a fact about this wiki's contents, and the contents
  // is what someone came here to read -- putting it behind another nav item
  // would make the one list that can undo a mistake the hardest one to find.
  const deleted = await api(`/workspaces/${encodeURIComponent(state.workspace)}/pages-deleted`)
    .catch(() => null);

  if (!types.length && !(deleted || []).length) {
    view.done(`<h1>Index</h1><div class="empty">No pages yet — the index is
      written by the first ingest. <a href="#/overview">Start here</a>.</div>`);
    return;
  }
  // The freshness word is written out, not left to the dot's hover title: a
  // touch screen has no hover, and colour alone names nothing. A page whose
  // freshness is unknown gets no word -- every page would carry the same one.
  const known = state.pages.some((p) => freshnessOf(p) !== FRESH_UNKNOWN);
  const row = (p) => {
    const f = freshnessOf(p);
    return `<a href="#/page/${encodeURIComponent(p.slug)}">${freshDot(p)}<span>${esc(p.title || p.slug)}</span>${
      f === FRESH_UNKNOWN ? "" : `<span class="fresh-word">${esc(f.word)}</span>`}</a>`;
  };
  if (!view.done(`<h1>Index</h1>
    <p class="view-deck">${known
      ? "Every page, grouped by type. Each page’s freshness — Fired, Cooling or Stale — is written beside its title."
      : "Every page, grouped by type. Freshness shows here once a build has recorded one."}</p>
    <div class="type-cards">
      ${types.map((t) => `<div class="type-card">
        <div class="type-card-head">
          <div class="group-label">${esc(TYPE_LABELS[t] || t)}</div>
          <span class="count">${byType[t].length}</span>
        </div>
        ${[...byType[t]].sort(byTitle).map(row).join("")}
      </div>`).join("")}
    </div>
    ${deletedPagesSection(deleted)}`)) return;

  wireRestore();
}

// deletedPagesSection lists what has been deleted and offers it back.
//
// Returns nothing when the endpoint is unavailable or nothing has been deleted:
// an empty "Deleted pages · 0" heading on every bench would be permanent
// furniture advertising a feature most readers never use.
function deletedPagesSection(deleted) {
  if (!deleted || !deleted.length) return "";
  return `
    <div class="sec-head"><div class="group-label">Deleted pages · ${deleted.length}</div></div>
    <p class="hint">These stay deleted: builds are told not to write them again.
      Restoring one lets the next build produce it.</p>
    <div class="type-cards">
      <div class="type-card">
        ${deleted.map((d) => `
          <div class="deleted-row">
            <div>
              <div>${esc(d.title || d.slug)}</div>
              <div class="hint">${esc(d.reason || "no reason given")} · deleted ${esc(relTime(d.deleted))}</div>
            </div>
            <button class="linkish" data-restore="${esc(d.slug)}">restore</button>
          </div>`).join("")}
      </div>
    </div>`;
}

function wireRestore() {
  for (const b of document.querySelectorAll("[data-restore]")) {
    once(b, async () => {
      try {
        const out = await api(
          `/workspaces/${encodeURIComponent(state.workspace)}/pages-deleted/${encodeURIComponent(b.dataset.restore)}/restore`,
          { method: "POST" });
        // Two different outcomes, and the difference matters to the reader:
        // the page is back now, or only the next build can bring it back
        // because the stored copy was already swept.
        await refreshPages();
        toast(out && out.pageBack
          ? "Page restored"
          : "Restored — the next build will write this page again");
        showIndex();
      } catch (err) {
        if (!err.handled) toast(err.message);
      }
    });
  }
}

// ---- the build log ----------------------------------------------------------
// The durable, page-level record of what happened to this wiki and when. It is
// deliberately NOT the Ingest run timeline: that view is the current state of
// the machine, this one is the history, and both are worth having.
//
// kiln generates a `log` artifact on every run, but it is markdown-only -- a
// heading and three bullets per entry, with no page list, no unit counts and no
// prose to render. So the entries are read from the run records the Ingest feed
// already uses, which is the fallback the design names. The artifact itself is
// untouched and still served to agents over MCP.
let logFilter = "all";

// Titles are the log's own vocabulary, not the timeline's: a line in a history
// says what a build DID ("Imported 6 pages"), where a live feed says what is
// happening to it now ("Ingesting — 4 of 9 units done").
function logTitle(r) {
  if (r.status === "running") return r.trigger === "research" ? "Researching" : "Firing";
  if (r.status === "queued") return "Queued";
  // A research run answers a review question; it never imports pages, so it
  // must not be described in the build's terms.
  if (r.trigger === "research") {
    if (r.status === "failed") return "Research failed";
    if (r.status === "canceled") return "Research canceled";
    if (r.status === "over_budget") return "Research stopped at the budget cap";
    return "Researched a review question";
  }
  if (r.status === "failed") return "Failed";
  if (r.status === "over_budget") return "Stopped at the budget cap";
  if (r.status === "canceled") return "Canceled";
  const n = (r.pagesCreated || 0) + (r.pagesUpdated || 0) + (r.pagesDeleted || 0);
  if (!n) return "Nothing changed";
  return `Imported ${n} page${n === 1 ? "" : "s"}`;
}

// One or two sentences in kiln's voice. Every clause is read off the run row --
// nothing here is invented, and a build that changed nothing gets the sentence
// that says so is the normal, successful outcome rather than an empty state.
function logSummary(r) {
  if (r.status === "running") {
    const total = r.unitsTotal || 0, done = r.unitsDone || 0;
    if (!total) return "Planning what to rebuild.";
    return `${total} unit${total === 1 ? "" : "s"} planned; ${done} written so far.`;
  }
  if (r.status === "queued") return "Waiting for a worker to claim it.";
  if (r.trigger === "research") {
    if (r.status === "failed") return "The research pass did not finish.";
    if (r.status === "canceled") return "The research pass was canceled before it finished.";
    if (r.status === "over_budget") return "The run reached its budget cap and stopped before finishing.";
    return "Read the sources to answer a question filed under Reviews. The findings are on that review item; no pages were written.";
  }
  if (r.status === "failed") return "The build did not finish.";
  if (r.status === "over_budget") return "The run reached its budget cap and stopped before finishing.";
  if (r.status === "canceled") return "The build was canceled before it finished.";
  const parts = [];
  if (r.pagesCreated) parts.push(`${r.pagesCreated} created`);
  if (r.pagesUpdated) parts.push(`${r.pagesUpdated} updated`);
  if (r.pagesDeleted) parts.push(`${r.pagesDeleted} removed`);
  if (!parts.length) {
    if (r.status === "partial") return "Some units failed and no pages changed; they keep their stale hash and retry next run.";
    // The cached-hash sentence claims no model calls, which only a free run can say.
    return Number(r.costUsd) > 0
      ? "No pages were created, updated or removed, but the run used the model."
      : "Every unit matched its cached content hash. No model calls were made.";
  }
  const n = (r.pagesCreated || 0) + (r.pagesUpdated || 0) + (r.pagesDeleted || 0);
  const lead = r.status === "partial" ? "Some units failed and will retry next run. " : "";
  return `${lead}${n === 1 ? "One page" : `${n} pages`} changed: ${parts.join(", ")}.`;
}

// The footer's three facts. Units read "N planned · M written" -- how many the
// content-hash gate SPARED is the number this line wants and the run row does
// not carry, so it says what was planned rather than implying a total.
function logFooter(r) {
  const out = [];
  if (r.unitsTotal) {
    out.push(`${r.unitsTotal} planned · ${r.unitsDone || 0} written`);
  }
  if (r.tokens > 0) out.push(humanTokens(r.tokens));
  if (r.costUsd > 0) out.push(money(r.costUsd) + (r.status === "running" ? " so far" : ""));
  else if (r.status !== "running" && r.status !== "queued") out.push("$0.00");
  return out;
}

async function showLog() {
  const view = beginView("Log", "log");
  try {
    // Deeper than the top bar's ten: this is the record, not the dashboard.
    const runs = await api(`/workspaces/${encodeURIComponent(state.workspace)}/runs?limit=50`);
    if (!view.current()) return;

    const changed = (r) => (r.pagesCreated || 0) + (r.pagesUpdated || 0) + (r.pagesDeleted || 0) > 0;
    const failed = (r) => r.status === "failed" || r.status === "over_budget";
    const shown = logFilter === "changed" ? runs.filter(changed)
      : logFilter === "failures" ? runs.filter(failed)
      : runs;

    // Runs group under the calendar day they started, newest first, in the same
    // words relTime() uses everywhere else.
    const days = [];
    for (const r of shown) {
      const label = relTime(r.created);
      if (!days.length || days[days.length - 1].label !== label) {
        days.push({ label, iso: r.created, runs: [] });
      }
      days[days.length - 1].runs.push(r);
    }

    const pill = (key, label) =>
      `<button class="pill" data-log-filter="${key}" aria-pressed="${logFilter === key}">${label}</button>`;

    view.done(`
      <div class="head-row">
        <h1>Log</h1>
        <div class="pills head-actions" role="group" aria-label="Filter the log">
          ${pill("all", "All")}${pill("changed", "Changed pages")}${pill("failures", "Failures")}
        </div>
      </div>
      <p class="view-deck">Written by kiln on every run, never by the agent.
        What each build read, wrote, gated and spent.</p>
      ${days.length ? days.map((d) => {
        const spent = d.runs.reduce((n, r) => n + (Number(r.costUsd) || 0), 0);
        return `<section class="log-day">
          <div class="log-day-head">
            <!-- The DATE is the <time>, not the total: the poll re-renders
                 every time[datetime] from relTime() so "today" becomes
                 "yesterday" without a reload, and a total living in one would
                 be overwritten with a date on the first tick. -->
            <time class="group-label" datetime="${esc(d.iso)}" title="${esc(d.iso)}">${esc(d.label)}</time>
            <span class="log-rule"></span>
            <span class="log-day-total">${d.runs.length} run${
              d.runs.length === 1 ? "" : "s"} · ${money(spent)}</span>
          </div>
          ${d.runs.map((r) => `<article class="log-entry">
            <div class="log-entry-head">
              <span class="tl-dot run-${esc(r.status)}" aria-hidden="true"></span>
              <strong>${esc(logTitle(r))}</strong>
              ${r.ref ? `<span class="mono">${esc(r.ref)}</span>` : ""}
              ${r.trigger ? `<span class="chip">${esc(r.trigger)}</span>` : ""}
              <span class="log-when">${r.status === "running" ? "in progress" : esc(relTime(r.created))}</span>
            </div>
            <p class="log-summary">${esc(logSummary(r))}</p>
            ${runErrorHTML(r)}
            ${(() => {
              const f = logFooter(r);
              return f.length ? `<div class="log-foot">${f.map((x) => `<span>${esc(x)}</span>`).join("")}</div>` : "";
            })()}
          </article>`).join("")}
        </section>`;
      }).join("")
      : `<div class="empty">${logFilter === "all"
          ? `Nothing logged yet — kiln writes an entry on every run.
             <a href="#/ingest">Ingest to start one</a>.`
          : "No runs match this filter."}</div>`}`);

    for (const b of document.querySelectorAll("[data-log-filter]")) {
      b.addEventListener("click", () => {
        if (logFilter === b.dataset.logFilter) return;
        logFilter = b.dataset.logFilter;
        showLog();
      });
    }
  } catch (err) {
    if (!err.handled) view.done(banner(err));
  }
}

// ---- review icons -----------------------------------------------------------
// A review list repeats the same handful of words down the page: what is being
// asked about. As a glyph in a tinted square that column is scannable at a
// glance; as text it was a column of near-identical chips to be read one by
// one. Drawn in currentColor so the kind palette applies, aria-hidden because
// the kind's name rides alongside in text -- replaced on screen, never actually
// removed. Names are distinct from sources.js's: both files are classic scripts
// sharing one global scope, where a repeated top-level const is a SyntaxError
// that would take down the whole UI.
const iconSave = `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M2 2h9.2L14 4.8V14H2V2zM5.2 3h4.4v3.2H5.2zM4 9h8v4H4z"/></svg>`;
const iconDeletion = `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M6 1h4v1h4v2H2V2h4V1zM3 5h10l-.8 10H3.8L3 5zm3 2v6h1V7H6zm3 0v6h1V7H9z"/></svg>`;
const iconContradiction = `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.6 5.6h10.8v1.8H2.6zM2.6 9h10.8v1.8H2.6zM10.4 1.4l1.7.9-6.5 12.4-1.7-.9z"/></svg>`;
const iconUncertain = `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.6c-2.3 0-4 1.5-4.2 3.6l2 .2C5.9 4.2 6.8 3.5 8 3.5c1.2 0 2 .6 2 1.5 0 .7-.4 1.2-1.3 1.9-1.1.9-1.7 1.6-1.7 2.9v.6h2v-.5c0-.8.3-1.2 1.2-1.9C11.4 7.1 12 6.2 12 5c0-2-1.6-3.4-4-3.4zM6.9 12.1h2.2v2.3H6.9z"/></svg>`;
const iconGap = `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2h4.4v1.8H3.8v2.6H2V2zM9.6 2H14v4.4h-1.8V3.8H9.6V2zM2 9.6h1.8v2.6h2.6V14H2V9.6zM12.2 9.6H14V14H9.6v-1.8h2.6V9.6z"/></svg>`;
const iconBudget = `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M1 3h14v10H1V3zm1.8 1.8v6.4h10.4V4.8H2.8z"/><path d="M8 5.9a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2z"/></svg>`;
const iconStorage = `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.2c3.3 0 5.8 1 5.8 2.2S11.3 5.6 8 5.6 2.2 4.6 2.2 3.4 4.7 1.2 8 1.2zM2.2 5.4c1.3.9 3.4 1.4 5.8 1.4s4.5-.5 5.8-1.4v2.4c0 1.2-2.5 2.2-5.8 2.2s-5.8-1-5.8-2.2V5.4zM2.2 9.6c1.3.9 3.4 1.4 5.8 1.4s4.5-.5 5.8-1.4V12c0 1.2-2.5 2.2-5.8 2.2S2.2 13.2 2.2 12V9.6z"/></svg>`;

const REVIEW_KIND_ICONS = {
  deletion: iconDeletion, contradiction: iconContradiction, uncertain: iconUncertain,
  gap: iconGap, budget: iconBudget, storage: iconStorage,
};

// iconChip swaps a word for its glyph and keeps the word as the tooltip and the
// accessible name. `kind` is free-form text chosen by whatever filed the review,
// so anything unmapped falls back to the word it always was -- a chip with no
// glyph and no label would be a decision nobody can read. `extra` carries a
// palette class (the kind-* colours) for callers that have one.
const iconChip = (icons, name, extra = "") => icons[name]
  ? `<span class="chip icon-chip ${extra}" title="${esc(name)}">${icons[name]}<span class="sr-only">${esc(name)}</span></span>`
  : `<span class="chip ${extra}">${esc(name)}</span>`;

// ---- reviews: a decision inbox ----------------------------------------------
// The old view was a vertical stack of cards where the evidence a decision
// rests on was prose inside the card. List and detail split them, so the
// question is on the left and everything needed to answer it is on the right.
//
// reviewFilter is which queue is showing; selectedReviewIndex is the row the
// keyboard acts on. Both are view state, not persisted: the inbox should open
// on what needs you.
let reviewFilter = "open";
let selectedReviewIndex = 0;
let reviewRows = [];
// reviewSelectId asks the next render to select that review (and open its
// detail on a narrow screen) instead of whatever sits at the old index. It is
// how a review stays selected after it changes queue under the reader.
let reviewSelectId = null;
// The open reviews and gap rows as of the last fetch, shared by the render and
// the poll so the pills and the list are always computed from the same data.
let reviewOpen = [];
let reviewGapRows = [];
// Ids that were being researched the last time anyone looked, and ids whose
// research has finished but whose findings nobody has opened since. The first
// is how "finished" is noticed; the second is the "new findings" chip.
let researchWatch = new Set();
const reviewFresh = new Set();

// Action labels are per kind: "approve" means something different for a
// deletion than for a gap, and a button reading "approve" says neither.
// Deletion's approve is the one destructive click in the UI -- it authorizes
// the next build's delete cascade -- so it wears the danger palette and keeps
// the two-step confirm.
const REVIEW_ACTIONS = {
  contradiction: {
    approve: { key: "A", label: (r) => {
      const name = r.unit ? unitSource(r.unit).name : "";
      return name ? `Accept ${name}` : "Accept this source";
    } },
    keep: { key: "K", label: () => "Keep both, note the conflict", quiet: true },
    dismiss: { key: "X", label: () => "Dismiss", quiet: true },
  },
  uncertain: {
    approve: { key: "A", label: () => "Treat as aspirational" },
    keep: { key: "K", label: () => "Ask the author", quiet: true },
    dismiss: { key: "X", label: () => "Dismiss", quiet: true },
  },
  deletion: {
    approve: { key: "A", label: () => "Approve deletion", danger: true },
    keep: { key: "K", label: () => "Keep the pages", quiet: true },
    dismiss: { key: "X", label: () => "Decide later", quiet: true },
  },
  gap: {
    approve: { key: "A", label: () => "Plan the page" },
    keep: { key: "K", label: () => "Not needed", quiet: true },
    dismiss: { key: "X", label: () => "Dismiss", quiet: true },
  },
};
// A kind nobody wrote a vocabulary for still resolves; it just uses the queue's
// own words rather than a wrong sentence.
const REVIEW_ACTIONS_FALLBACK = {
  approve: { key: "A", label: () => "Approve" },
  keep: { key: "K", label: () => "Keep", quiet: true },
  dismiss: { key: "X", label: () => "Dismiss", quiet: true },
};
const actionsFor = (kind) => REVIEW_ACTIONS[kind] || REVIEW_ACTIONS_FALLBACK;
const kindClass = (kind) =>
  REVIEW_ACTIONS[kind] ? `k-${kind}` : "k-other";

// The pool a queue draws from. "Researching" is a flag on an open review, not
// a status of its own: a question someone handed to a worker is still waiting
// for a human. "Answered" covers both statuses a resolution writes, 'resolved'
// and 'approved'. `shown` is that second fetch; it is null for every other queue.
function setReviewRows(open, shown) {
  reviewRows = reviewFilter === "gaps" ? reviewGapRows
    : reviewFilter === "answered" ? (shown ?? reviewRows)
    : reviewFilter === "researching" ? open.filter((r) => r.researching)
    : open.filter((r) => !r.researching);
}

const reviewCounts = (open) => ({
  open: open.filter((r) => !r.researching).length,
  researching: open.filter((r) => r.researching).length,
  gaps: reviewGapRows.length,
});

function inboxPillsHTML(counts) {
  const pill = (key, label) =>
    `<button class="pill" data-filter="${key}" aria-pressed="${reviewFilter === key}">${label}</button>`;
  return `${pill("open", `Open ${counts.open}`)}
    ${pill("researching", `Researching ${counts.researching}`)}
    ${counts.gaps || reviewFilter === "gaps"
      // A bench with no gaps says nothing rather than "Gaps 0" -- but
      // the queue stays reachable by hash, and arriving there to find
      // no pill pressed is a page that looks broken.
      ? pill("gaps", `Gaps ${counts.gaps}`) : ""}
    ${pill("answered", "Resolved")}`;
}

function inboxRowsHTML() {
  if (!reviewRows.length) {
    return `<div class="empty">${reviewFilter === "answered"
      ? "Nothing resolved yet. Answered reviews are kept here as a record of what was decided."
      : reviewFilter === "researching"
        ? "Nothing is being researched right now."
        : reviewFilter === "gaps"
          ? (state.pages.length
              ? "No gaps — every link resolves to an existing page."
              : "Nothing to check yet — gaps are links the wiki wants and does not have.")
          : `No open reviews. Builds file one here when they need a decision,
           such as confirming a deletion after a source disappears.`}</div>`;
  }
  return reviewRows.map((r, i) => `
    <button class="inbox-row ${kindClass(r.kind)}" data-idx="${i}"
            aria-current="${i === selectedReviewIndex}">
      <span class="inbox-row-top">
        <span class="kind-sq">${REVIEW_KIND_ICONS[r.kind] || iconUncertain}</span>
        <span class="kind-name">${esc(r.kind)}</span>
        ${reviewFresh.has(r.id) ? `<span class="chip new-findings">new findings</span>` : ""}
        <span class="inbox-row-when">${r.gap
          ? `wanted by ${esc(r.wantedBy)}`
          : esc(relTime(r.created))}</span>
      </span>
      <span class="inbox-row-title">${esc(r.title)}</span>
      <span class="inbox-row-unit">${r.gap ? "not written yet"
        : esc(r.unit ? unitSource(r.unit).name : (r.pageSlug || ""))}</span>
    </button>`).join("");
}

// noteResearchDone compares the open reviews with the ones last seen being
// researched and returns those that stopped. Each is marked "new findings"
// until it is next viewed. A review that vanished (resolved elsewhere) is
// forgotten without comment.
function noteResearchDone(open) {
  const finished = open.filter((r) => !r.researching && researchWatch.has(r.id));
  for (const r of finished) reviewFresh.add(r.id);
  researchWatch = new Set(open.filter((r) => r.researching).map((r) => r.id));
  return finished;
}

function announceResearchDone(r) {
  toast(`Research finished: ${r.title}`, {
    action: "Open",
    onAction: () => {
      reviewFilter = "open";
      reviewSelectId = r.id;
      if (location.hash === "#/reviews") showReviews(false);
      else location.hash = "#/reviews";
    },
  });
}

// showReviews keeps its old signature: `true` is the resolved queue, which is
// now a filter pill rather than a separate route. Every hash it has ever had
// stays routable.
async function showReviews(history) {
  // `true` is the resolved queue and "gaps" is the gaps queue; anything else
  // leaves whichever pill was last chosen alone, so re-rendering after an
  // action does not throw the reader back to Open.
  if (history === "gaps") reviewFilter = "gaps";
  else if (history) reviewFilter = "answered";
  const view = beginView("Reviews", "reviews");
  try {
    // "answered" covers both statuses a resolution writes, 'resolved' and
    // 'approved'; asking for either alone would hide half the history.
    const [open, shown, gaps] = await Promise.all([
      api(`/workspaces/${encodeURIComponent(state.workspace)}/reviews?status=open`),
      reviewFilter !== "answered"
        ? null
        : api(`/workspaces/${encodeURIComponent(state.workspace)}/reviews?status=answered`),
      // Rides the same revision-keyed cache as everything else here, so the
      // count on the pill costs a 304 rather than a scan.
      api(`/workspaces/${encodeURIComponent(state.workspace)}/gaps`).catch(() => []),
    ]);
    if (!view.current()) return;

    // Demand is scaled against the most-wanted gap, so the bars compare with
    // each other rather than with an invented ceiling.
    const peak = Math.max(...gaps.map((g) => Number(g.wantedBy) || 0), 1);
    reviewGapRows = gaps.map((g) => ({
      id: `gap:${g.slug}`, kind: "gap", gap: true, slug: g.slug, title: g.slug,
      wantedBy: Number(g.wantedBy) || 0, peak,
    }));
    reviewOpen = open;

    setReviewRows(open, shown);
    // A review that finished researching while nobody was on this screen.
    const finished = noteResearchDone(open);
    let openedByName = false;
    if (reviewSelectId) {
      const at = reviewRows.findIndex((r) => r.id === reviewSelectId);
      if (at >= 0) {
        selectedReviewIndex = at;
        reviewFresh.delete(reviewSelectId);
        // Asked for by name: on a narrow screen that means the detail, not
        // the list it was picked from.
        document.body.classList.add("inbox-detail-open");
        openedByName = true;
      }
      reviewSelectId = null;
    }
    if (selectedReviewIndex >= reviewRows.length) selectedReviewIndex = 0;
    // On a wide screen the selected row's detail is already on show, which is
    // what "viewed" means; on a narrow one it is hidden until picked.
    if (!NARROW.matches) reviewFresh.delete(reviewRows[selectedReviewIndex]?.id);

    if (!view.done(`<div class="inbox">
      <div class="inbox-list">
        <div class="inbox-head">
          <div class="view-head">
            <h1>Reviews</h1>
            <button class="help-btn" data-help="reviews"
              aria-label="What is this page for?" title="What is this page for?">?</button>
          </div>
          <p>Decisions a build could not make on its own.</p>
          <div class="pills" id="inbox-pills" role="group" aria-label="Filter reviews">
            ${inboxPillsHTML(reviewCounts(open))}
          </div>
        </div>
        <div class="inbox-scroll" id="inbox-scroll" role="group" aria-label="Reviews">
          ${inboxRowsHTML()}
        </div>
      </div>
      <div class="inbox-detail" id="inbox-detail">${reviewDetailHTML(reviewRows[selectedReviewIndex])}</div>
    </div>`)) return;

    for (const r of finished) announceResearchDone(r);
    wireInbox(view);
    // Arrived by name (a review followed into Researching, or opened from a
    // toast) on a screen too narrow to show the list: land on the detail.
    if (openedByName && NARROW.matches) {
      const h = $("inbox-detail").querySelector("h2");
      if (h) { h.tabIndex = -1; h.focus(); }
    }
  } catch (err) {
    if (!err.handled) view.done(banner(err));
  }
}

// reviewDetailHTML is the right pane: the question, what it rests on, and the
// buttons that answer it. Rendered from the row already in memory, so moving
// the selection costs no request.
// A gap is a question the wiki is already asking -- a page its own content
// links to and does not have -- so it belongs in the queue of things waiting on
// a person, not in a tab of its own next to Overview and Graph. It differs from
// the rest of the inbox in one way: nothing has filed it yet. Asking is what
// files it, after which it appears under Open as an ordinary gap review with
// the vocabulary that kind already has.
function gapDetailHTML(r) {
  return `
    <button class="btn quiet inbox-back" id="inbox-back">← All reviews</button>
    <div class="meta">
      <span class="kind-pill k-gap">gap</span>
      <span class="meta-when">wanted by ${esc(r.wantedBy)} page${r.wantedBy === 1 ? "" : "s"}</span>
    </div>
    <h2>${esc(r.slug)}</h2>
    <div class="detail">Existing pages link to this and it has never been written.
      Asking for it files a question here, so the next build plans the page.</div>
    <div class="bar"><span class="fill-soft" data-w="${Math.round(r.wantedBy / r.peak * 100)}"></span></div>
    <div class="action-bar">
      <button class="btn" data-gap="${esc(r.slug)}">Ask for it</button>
      <span class="action-hint">↑↓ to move</span>
    </div>
    <div id="review-note" class="hint" role="status"></div>`;
}

// RESEARCH_FAILED_PREFIX is how internal/worker records a pass that broke: the
// failure is stored in the same field as findings, behind this exact prefix.
// Without it being recognised here, an engine error is rendered as if it were
// the answer to the question.
const RESEARCH_FAILED_PREFIX = "Research did not complete: ";

// researchBlockHTML renders what a research pass left on a review: findings,
// or -- when the pass failed -- a plain statement that nothing was learned,
// with the raw cause one disclosure down for whoever needs to report it.
const researchFailed = (r) => Boolean(r.research && r.research.startsWith(RESEARCH_FAILED_PREFIX));

function researchBlockHTML(r) {
  if (!r.research) return "";
  if (researchFailed(r)) {
    const cause = r.research.slice(RESEARCH_FAILED_PREFIX.length);
    return `<div class="research-findings research-failed">
      <div class="rf-label">Research failed · ${esc(relTime(r.researched))}</div>
      <p class="rf-headline">Research didn't finish. The question is unchanged.</p>
      <details class="rf-cause"><summary>What went wrong</summary>
        <div class="detail mono">${esc(cause)}</div></details>
    </div>`;
  }
  return `<div class="research-findings">
      <div class="rf-label">Research findings · ${esc(relTime(r.researched))}</div>
      <div class="detail">${esc(r.research)}</div>
    </div>`;
}

function reviewDetailHTML(r) {
  if (!r) return `<div class="empty">Select a review to see it here.</div>`;
  if (r.gap) return gapDetailHTML(r);
  const acts = actionsFor(r.kind);
  const keys = (r.actions && r.actions.length ? r.actions : ["dismiss"]);
  return `
    <button class="btn quiet inbox-back" id="inbox-back">← All reviews</button>
    <div class="meta">
      <span class="kind-pill ${kindClass(r.kind)}">${esc(r.kind)}</span>
      ${r.unit ? `<span class="mono">${esc(unitSource(r.unit).name)}</span>` : ""}
      ${r.pageSlug ? `<a href="#/page/${encodeURIComponent(r.pageSlug)}">${esc(r.pageSlug)}</a>` : ""}
      <span class="meta-when">${r.status === "open"
        ? `filed ${filerLabel(r) ? `by ${esc(filerLabel(r))} ` : ""}${esc(relTime(r.created))}`
        : `${esc(r.status)} ${esc(relTime(r.resolved || r.created))}`}</span>
    </div>
    <h2>${esc(r.title)}</h2>
    ${proposalBlockHTML(r)}
    <div class="detail">${esc(r.detail)}</div>
    ${researchBlockHTML(r)}
    ${r.researching ? `<p class="hint" role="status">A worker is reading the sources
      for this question. Findings appear here when it finishes.</p>` : ""}
    ${r.status !== "open" ? "" : `<div class="action-bar">
      ${keys.map((a) => {
        const spec = acts[a] || REVIEW_ACTIONS_FALLBACK[a] || { key: "", label: () => a };
        const cls = spec.danger ? "btn danger" : spec.quiet ? "btn quiet" : "btn";
        return `<button class="${cls}" data-review="${esc(r.id)}" data-action="${esc(a)}"
          data-key="${esc(spec.key)}">${esc(spec.label(r))}${spec.key ? `<kbd>${esc(spec.key)}</kbd>` : ""}</button>`;
      }).join("")}
      ${r.researchable && !r.researching
        ? (researchFailed(r)
          ? `<button class="btn quiet" data-research="${esc(r.id)}"
              title="Starts a new research run. Like a build, it uses the model and is billed.">Try again</button>`
          : `<button class="btn quiet" data-research="${esc(r.id)}">Research</button>`)
        : ""}
      ${r.promotable ? `<button class="btn" id="promote-open" aria-expanded="false"
          aria-controls="promote-form">Pin as a correction…</button>` : ""}
      <span class="action-hint">↑↓ to move · shortcuts work anywhere on this screen</span>
    </div>`}
    ${r.promotable && r.status === "open" ? promoteFormHTML(r) : ""}
    <div id="review-note" class="hint" role="status"></div>`;
}

// filerLabel names who filed a review, for the line under its kind. Decided by
// originKind, never by the name: a key's name is whatever its minter typed,
// and a key called "session" must still read as a key.
function filerLabel(r) {
  switch (r.originKind) {
    case "key": return `key “${r.origin}”`;
    case "session": return "a member";
    case "local": return "this instance";
    default: return "";
  }
}

// proposalBlockHTML shows a proposed correction's text verbatim and read-only,
// apart from the agent's rationale below it: this is the text that would be
// pinned, and it has to be read as written before anyone decides to.
function proposalBlockHTML(r) {
  if (r.kind !== "correction" || !r.proposed) return "";
  return `<div class="research-findings">
      <div class="rf-label">Proposed correction${filerLabel(r)
        ? ` · from <span class="rf-name">${esc(filerLabel(r))}</span>` : ""}</div>
      <div class="detail">${esc(r.proposed)}</div>
    </div>`;
}

// promoteFormHTML is the inline form behind "Pin as a correction". The
// textarea starts as the proposal and may be edited; what is pinned is what it
// holds when confirmed, never the proposal itself. Confirming needs the
// explicit "I have read this text" tick, because a pinned correction steers
// every future rebuild of the page and this one was written by an agent.
// No keyboard shortcut: this is the one inbox action that changes a page.
function promoteFormHTML(r) {
  return `<div class="promote-form" id="promote-form" hidden>
      <label class="group-label" for="promote-text">Correction to pin — edit it if needed</label>
      <textarea id="promote-text" rows="6">${esc(r.proposed)}</textarea>
      <label class="check">
        <input type="checkbox" id="promote-read">
        I have read this text, and it should guide every rebuild of ${esc(r.pageSlug)}.
      </label>
      <div class="action-bar">
        <button class="btn" id="promote-confirm" data-promote="${esc(r.id)}">Pin correction</button>
        <button class="btn quiet" id="promote-cancel">Cancel</button>
      </div>
    </div>`;
}

// wireInbox binds the pane once per render: rows, pills, actions, and the
// keyboard that makes this an inbox rather than a list.
function wireInbox(view) {
  const note = (msg) => {
    const n = $("review-note");
    if (n) { n.textContent = msg; n.classList.add("error"); }
  };

  const select = (i, focusDetail) => {
    if (!reviewRows.length) return;
    selectedReviewIndex = (i + reviewRows.length) % reviewRows.length;
    // Selecting a row is viewing it: the "new findings" chip has done its job.
    if (reviewFresh.delete(reviewRows[selectedReviewIndex].id)) {
      // Removed in place: re-rendering the list would drop the focus of the
      // row that was just clicked.
      document.querySelector(`.inbox-row[data-idx="${selectedReviewIndex}"] .new-findings`)?.remove();
      lastRows = inboxRowsHTML();
    }
    for (const el of document.querySelectorAll(".inbox-row")) {
      const on = Number(el.dataset.idx) === selectedReviewIndex;
      el.setAttribute("aria-current", String(on));
      if (on) el.scrollIntoView({ block: "nearest" });
    }
    showDetail();
    if (focusDetail) {
      document.body.classList.add("inbox-detail-open");
      // Below 860px this hides the list the focused row lives in, which would
      // leave focus on nothing. Move it to the detail's heading, where a
      // screen reader starts reading the review it just opened.
      if (NARROW.matches) focusDetailHeading();
    }
  };
  const focusDetailHeading = () => {
    const h = $("inbox-detail").querySelector("h2");
    if (!h) return;
    h.tabIndex = -1;
    h.focus();
  };

  // The detail pane, rebuilt from the selected row. Shared by selection and by
  // the research poll, which has to replace a pane whose review just changed.
  const showDetail = () => {
    const r = reviewRows[selectedReviewIndex];
    $("inbox-detail").innerHTML = reviewDetailHTML(r);
    lastDetail = detailKey(r);
    sizeBars($("inbox-detail")); // a gap's demand bar; no-op for every other kind
    wireDetail();
  };
  const detailKey = (r) => (r ? `${r.id}|${r.researching}|${r.research ?? ""}|${r.status}` : "");

  // Rows and pills are re-rendered in place by the poll, so their handlers are
  // bound by functions that can run again over the new elements -- separately,
  // because rebinding the pills that were not replaced would fire twice.
  const wireRows = () => {
    for (const b of document.querySelectorAll(".inbox-row")) {
      b.addEventListener("click", () => select(Number(b.dataset.idx), true));
    }
  };
  const wirePills = () => {
    for (const b of document.querySelectorAll("[data-filter]")) {
      b.addEventListener("click", () => {
        if (reviewFilter === b.dataset.filter) return;
        reviewFilter = b.dataset.filter;
        selectedReviewIndex = 0;
        showReviews(false);
      });
    }
  };
  // What each region was last rendered from, so the poll can tell whether
  // anything it fetched actually changes what is on screen.
  let lastRows = inboxRowsHTML();
  let lastPills = inboxPillsHTML(reviewCounts(reviewOpen));
  let lastDetail = detailKey(reviewRows[selectedReviewIndex]);
  wireRows();
  wirePills();

  const resolve = async (btn) => {
    const r = reviewRows[selectedReviewIndex];
    // The delete cascade is the one irreversible thing a click here can
    // authorize, so approving a deletion arms first and commits second.
    if (btn.dataset.action === "approve" && r?.kind === "deletion"
        && !armButton(btn, "approve")) return;
    try {
      await api(`/workspaces/${encodeURIComponent(state.workspace)}/reviews/${encodeURIComponent(btn.dataset.review)}/resolve`,
        { method: "POST", body: { action: btn.dataset.action } });
      // Decrement the badge locally: resolution may not bump the wiki
      // revision, so an ETag'd refetch could 304 to the stale list.
      updateReviewsBadge(Number($("reviews-badge").textContent || 1) - 1);
      toast(`Review ${btn.dataset.action === "approve" ? "approved" : "resolved"}`);
      // The row leaves the list and the next one takes the selection, so a
      // queue can be worked through without reaching for the mouse.
      document.body.classList.remove("inbox-detail-open");
      showReviews(false);
    } catch (err) {
      if (!err.handled) note(err.message);
    }
  };

  function wireDetail() {
    $("inbox-back")?.addEventListener("click", () => {
      document.body.classList.remove("inbox-detail-open");
      // Back un-hides the list; put focus on the row that was open so the
      // reader resumes where they left, not at the top of the page.
      document.querySelector('.inbox-row[aria-current="true"]')?.focus();
    });
    for (const b of document.querySelectorAll("#inbox-detail [data-review]")) {
      once(b, () => resolve(b));
    }
    // Not once(): that helper hands the button back on the way out, and this
    // one must stay spent -- the server deduplicates open items on kind and
    // title, so asking twice asks once, and the button says so rather than
    // pretending the second click did something.
    for (const b of document.querySelectorAll("#inbox-detail [data-gap]")) {
      b.addEventListener("click", async () => {
        if (b.disabled) return;
        b.disabled = true;
        try {
          await api(`/workspaces/${encodeURIComponent(state.workspace)}/gaps/${encodeURIComponent(b.dataset.gap)}/request`,
            { method: "POST", body: {} });
          b.textContent = "Asked";
          b.classList.add("asked");
          toast("Asked — filed as a question under Open");
          refreshReviewsBadge();
        } catch (err) {
          b.disabled = false;
          if (!err.handled) note(err.message);
        }
      });
    }
    for (const b of document.querySelectorAll("#inbox-detail [data-research]")) {
      once(b, async () => {
        try {
          await api(`/workspaces/${encodeURIComponent(state.workspace)}/reviews/${encodeURIComponent(b.dataset.research)}/research`,
            { method: "POST", body: {} });
          // Nothing is resolved, so the badge is left alone: the question is
          // still waiting for a human, now with a reader working on it.
          toast("Research queued");
          // The review moves out of Open the moment it is queued. Follow it:
          // switch to the Researching queue and keep it selected, so the
          // reader sees it being worked on rather than being thrown at
          // whichever review slid into its place.
          reviewFilter = "researching";
          reviewSelectId = b.dataset.research;
          showReviews(false);
        } catch (err) {
          if (!err.handled) note(err.message);
        }
      });
    }

    // Pinning a proposed correction: the form opens in place under the
    // proposal, and confirming needs the "I have read this text" tick. The
    // tick is checked on click rather than by disabling the button, so the
    // button stays reachable and says what is missing.
    const promoteOpen = $("promote-open");
    const promoteForm = $("promote-form");
    if (promoteOpen && promoteForm) {
      promoteOpen.addEventListener("click", () => {
        promoteForm.hidden = false;
        promoteOpen.setAttribute("aria-expanded", "true");
        $("promote-text").focus();
      });
      $("promote-cancel").addEventListener("click", () => {
        promoteForm.hidden = true;
        $("promote-text").value = reviewRows[selectedReviewIndex]?.proposed ?? "";
        $("promote-read").checked = false;
        promoteOpen.setAttribute("aria-expanded", "false");
        promoteOpen.focus();
      });
      const confirmBtn = $("promote-confirm");
      once(confirmBtn, async () => {
        const text = $("promote-text").value.trim();
        if (!$("promote-read").checked) {
          note("Tick “I have read this text” to pin it.");
          $("promote-read").focus();
          return;
        }
        if (!text) {
          note("The correction is empty; there is nothing to pin.");
          return;
        }
        try {
          await api(`/workspaces/${encodeURIComponent(state.workspace)}/reviews/${encodeURIComponent(confirmBtn.dataset.promote)}/promote`,
            { method: "POST", body: { text } });
          updateReviewsBadge(Number($("reviews-badge").textContent || 1) - 1);
          toast("Correction pinned — applies from the next rebuild");
          document.body.classList.remove("inbox-detail-open");
          showReviews(false);
        } catch (err) {
          if (!err.handled) note(err.message);
        }
      });
    }
  }
  wireDetail();
  sizeBars($("inbox-detail"));

  // Document-level, so the shortcuts work anywhere on this screen rather than
  // only while a row has focus. Torn down with the view.
  const onKey = (e) => {
    if (!view.current()) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // While a correction is being pinned, the pane holds edits a shortcut
    // would sweep away (the arrows rebuild it, X dismisses the review), so
    // none of them apply -- wherever focus is, including Pin and Cancel.
    // Escape is Cancel.
    const promoting = $("promote-form");
    if (promoting && !promoting.hidden) {
      if (e.key === "Escape") { e.preventDefault(); $("promote-cancel")?.click(); }
      return;
    }
    // Suppressed while typing: without this, an "a" in the rail's filter box
    // would resolve whatever review happens to be selected.
    const t = e.target;
    if (t?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t?.tagName ?? "")) return;
    if (e.key === "ArrowDown") { e.preventDefault(); select(selectedReviewIndex + 1); return; }
    if (e.key === "ArrowUp") { e.preventDefault(); select(selectedReviewIndex - 1); return; }
    // Length-checked before the membership test: "".includes is vacuously
    // true, and a key event with no name (some synthetic and IME events have
    // one) would otherwise fall through to the action lookup.
    const key = e.key.toUpperCase();
    if (key.length !== 1 || !"AKX".includes(key)) return;
    // A held key must not walk the queue: auto-repeat would arm a deletion
    // and confirm it a few milliseconds later, or resolve item after item.
    // (Placed after the arrows, which are meant to repeat.)
    if (e.repeat) return;
    const btn = document.querySelector(`#inbox-detail [data-key="${key}"]`);
    if (btn) { e.preventDefault(); btn.click(); }
  };
  document.addEventListener("keydown", onKey);
  onViewCleanup(() => document.removeEventListener("keydown", onKey));

  // ---- research poll ----------------------------------------------------------
  // A research pass runs for minutes and nothing else on this screen changes
  // when it ends, so while any review is being researched the open list is
  // re-read every 10s. Like the Ingest feed's poll it patches the list in
  // place -- re-running the view would move focus to <main> and scroll to the
  // top every tick -- and it stops by itself once nothing is being researched.
  let timer = 0;
  onViewCleanup(() => clearTimeout(timer));
  const schedule = () => {
    clearTimeout(timer);
    if (reviewOpen.some((r) => r.researching)) timer = setTimeout(tick, 10000);
  };
  async function tick() {
    if (!view.current()) return;
    let open;
    try {
      open = await api(`/workspaces/${encodeURIComponent(state.workspace)}/reviews?status=open`);
    } catch (err) {
      if (!err?.handled) schedule(); // a blip: the screen's numbers are still the last true ones
      return;
    }
    if (!view.current()) return;
    const before = reviewRows[selectedReviewIndex]?.id;
    reviewOpen = open;
    const finished = noteResearchDone(open);
    updateReviewsBadge(open.length);
    if (reviewFilter === "open" || reviewFilter === "researching") {
      setReviewRows(open);
      const at = reviewRows.findIndex((r) => r.id === before);
      selectedReviewIndex = at >= 0 ? at : Math.min(selectedReviewIndex, Math.max(reviewRows.length - 1, 0));
    }
    // Only touch the DOM for what changed: a replaced pill or row would drop
    // the focus of a reader who happens to be on it.
    const pills = inboxPillsHTML(reviewCounts(open));
    if (pills !== lastPills) {
      $("inbox-pills").innerHTML = lastPills = pills;
      wirePills();
    }
    const rows = inboxRowsHTML();
    if (rows !== lastRows) {
      const hadFocus = document.activeElement?.classList?.contains("inbox-row");
      $("inbox-scroll").innerHTML = lastRows = rows;
      wireRows();
      if (hadFocus) document.querySelector('.inbox-row[aria-current="true"]')?.focus({ preventScroll: true });
    }
    if (detailKey(reviewRows[selectedReviewIndex]) !== lastDetail) showDetail();
    for (const r of finished) announceResearchDone(r);
    schedule();
  }
  schedule();
}

// showGraph renders the page graph from the materialized links: every live
// page, every resolved wikilink. A tiny force simulation, no libraries —
// repulsion, springs along edges, gravity to the center — run to rest before
// first paint so the layout is stable, not a spinning mobile.
async function showGraph() {
  const view = beginView("Graph", "graph");
  try {
    const { nodes, edges, totalPages } = await api(`/workspaces/${encodeURIComponent(state.workspace)}/graph`);
    if (!nodes.length) {
      view.done(`${viewHead("Graph", "graph")}<div class="empty">No pages yet — the graph draws
        itself once this bench has been ingested. <a href="#/overview">Start here</a>.</div>`);
      return;
    }

    // Sized after render: the canvas fills the content column and the
    // viewport height, so the graph uses the screen it is given.
    let W = 900, H = 640;
    const bySlug = new Map(nodes.map((n, i) => [n.slug, i]));
    const pts = nodes.map(() => ({ x: 0, y: 0, vx: 0, vy: 0, pinned: false }));
    // Physics scale with the canvas: the same 19 nodes should spread over a
    // 2000px canvas the way they spread over a 900px one. Equilibrium radius
    // goes as (repulse/gravity)^(1/3), so both knobs move together.
    let repulse = 2600, springLen = 90, gravity = 0.004;
    const seed = () => pts.forEach((p, i) => {
      // Deterministic golden-angle disc seeding: same graph, same picture.
      p.x = W / 2 + Math.sqrt(i + 1) * (Math.min(W, H) / 26) * Math.cos(i * 2.39996);
      p.y = H / 2 + Math.sqrt(i + 1) * (Math.min(W, H) / 26) * Math.sin(i * 2.39996);
    });
    const links = edges
      .map((e) => [bySlug.get(e.from), bySlug.get(e.to)])
      .filter(([a, b]) => a !== undefined && b !== undefined && a !== b);
    const neighbors = nodes.map(() => new Set());
    for (const [a, b] of links) { neighbors[a].add(b); neighbors[b].add(a); }

    const tick = (k) => {
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
          let dx = pts[i].x - pts[j].x, dy = pts[i].y - pts[j].y;
          const d2 = Math.max(64, dx * dx + dy * dy);
          const f = (repulse / d2) * k;
          const d = Math.sqrt(d2);
          dx /= d; dy /= d;
          pts[i].vx += dx * f; pts[i].vy += dy * f;
          pts[j].vx -= dx * f; pts[j].vy -= dy * f;
        }
      }
      for (const [a, b] of links) {
        const dx = pts[b].x - pts[a].x, dy = pts[b].y - pts[a].y;
        const d = Math.max(1, Math.hypot(dx, dy));
        const f = (d - springLen) * 0.015 * k;
        pts[a].vx += (dx / d) * f; pts[a].vy += (dy / d) * f;
        pts[b].vx -= (dx / d) * f; pts[b].vy -= (dy / d) * f;
      }
      for (const p of pts) {
        if (p.pinned) { p.vx = 0; p.vy = 0; continue; }
        // Gravity aims at the content-box center (labels hang right), and
        // is the only confinement: a hard position clamp would pile nodes
        // along the canvas edges whenever the layout outgrows it.
        p.vx += (W / 2 - 65 - p.x) * gravity * k;
        p.vy += (H / 2 - p.y) * gravity * k;
        p.x += Math.max(-8, Math.min(8, p.vx));
        p.y += Math.max(-8, Math.min(8, p.vy));
        p.vx *= 0.55; p.vy *= 0.55;
      }
    };

    // One palette for page type, shared with the tree dots, the index cards and
    // the palette rows, so a colour learned anywhere reads everywhere.
    const hue = { entity: "var(--type-entity)", synthesis: "var(--type-synthesis)",
                  source: "var(--type-source)", concept: "var(--type-concept)",
                  query: "var(--type-query)", comparison: "var(--type-comparison)" };
    const r = (n) => 5 + Math.min(9, Math.sqrt(n.links || 0) * 2.2);

    const typeCounts = {};
    for (const n of nodes) typeCounts[n.type] = (typeCounts[n.type] || 0) + 1;
    const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
    const truncated = totalPages > nodes.length
      ? ` · showing the ${nodes.length} most linked of ${totalPages}` : "";

    const icon = (d) => `<svg width="13" height="13" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" stroke-width="2" stroke-linecap="round"
      stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
    const iconReset = icon(`<polyline points="1 4 1 10 7 10"/>
      <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>`);
    const iconMax = icon(`<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M16 3h3a2 2 0 0 1 2 2v3"/>
      <path d="M16 21h3a2 2 0 0 0 2-2v-3"/><path d="M8 21H5a2 2 0 0 1-2-2v-3"/>`);
    const iconMin = icon(`<path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M16 3v3a2 2 0 0 0 2 2h3"/>
      <path d="M16 21v-3a2 2 0 0 1 2-2h3"/><path d="M8 21v-3a2 2 0 0 0-2-2H3"/>`);

    // The canvas takes the whole column; the toolbar floats over it and the
    // rail beside it says what is selected. Nothing is chrome above the graph
    // any more -- the graph is the view.
    // The canvas is the view, so the heading it needs is one nobody has to see:
    // without it the graph's only heading is the rail's node name, and the view
    // opens at <h2> under nothing.
    if (!view.done(`<div class="graph-view">
      <h1 class="sr-only">Graph</h1>
      <div id="graph-wrap">
        <div class="graph-toolbar">
          <div class="graph-bar">
          <div class="graph-search">
            <div class="graph-search-field" id="graph-search-field">
              <svg class="graph-search-glyph" viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M6.9 1.4a5.5 5.5 0 1 0 3.3 9.9l3.1 3.1 1.3-1.3-3.1-3.1a5.5 5.5 0 0 0-4.6-8.6zm0 1.9a3.6 3.6 0 1 1 0 7.2 3.6 3.6 0 0 1 0-7.2z"/></svg>
              <input id="graph-find" type="search" role="combobox" aria-expanded="false"
                aria-controls="graph-results" aria-autocomplete="list"
                autocomplete="off" spellcheck="false" placeholder="Find in graph"
                aria-label="Find a page in the graph by name or type">
              <span class="graph-find-count" id="graph-find-count" aria-live="polite"></span>
              <button class="graph-find-clear" id="graph-find-clear" aria-label="Clear the search" hidden>&times;</button>
              <kbd class="graph-find-slash" id="graph-find-slash">/</kbd>
            </div>
            <div class="graph-panel" id="graph-panel" hidden>
              <div class="graph-panel-list" id="graph-results" role="listbox"
                   aria-label="Pages in this graph"></div>
              <div class="graph-scope">
                <button class="graph-switch" id="graph-hop-toggle" aria-pressed="true">
                  <span class="graph-switch-track" aria-hidden="true"><span class="graph-switch-knob"></span></span>
                  <span>Include what matches link to</span>
                </button>
                <div class="graph-seg" id="graph-hops" role="group" aria-label="How far to follow links">
                  <button data-hops="1" aria-pressed="true">1 hop</button>
                  <button data-hops="2" aria-pressed="false">2 hops</button>
                </div>
                <span class="graph-scope-hint" id="graph-scope-hint" hidden>↑↓ move · ↵ open · esc clear</span>
              </div>
            </div>
          </div>
          <div class="graph-legend" role="group" aria-label="Filter by page type">
            ${Object.entries(typeCounts).map(([t, c]) =>
              `<button class="chip" data-type="${esc(t)}" aria-pressed="true">${typeDot(t, "")}${esc(t)}<span class="chip-count" data-count-for="${esc(t)}">${c}</span></button>`).join("")}
          </div>
          <div class="graph-controls" role="group" aria-label="View controls">
            <button id="graph-zoom-out" aria-label="Zoom out" title="Zoom out">&minus;</button>
            <span class="graph-zoom-level" id="graph-zoom-level" title="Zoom level">100%</span>
            <button id="graph-zoom-in" aria-label="Zoom in" title="Zoom in">+</button>
            <button id="graph-reset" aria-label="Reset view" title="Reset view">${iconReset}</button>
            <button id="graph-full" aria-label="Full screen" title="Full screen">${iconMax}</button>
          </div>
          </div>
          <!-- Says why the canvas is dimmed once the panel is closed, so a
               filtered graph is never a mystery. It sits under the bar, in the
               toolbar's own flow, so a bar that wraps pushes it down. -->
          <div class="graph-pill" id="graph-pill" hidden></div>
        </div>
        <!-- A group, not an img: an img makes its focusable descendants presentational,
             and every node in here is a labelled, focusable stop. -->
        <svg id="graph-svg" role="group" aria-label="Page link graph"></svg>
        <!-- A query that matches nothing greys the graph rather than emptying
             it: an empty rectangle reads as a broken view, and the thing the
             reader wants back is still there behind this. -->
        <div class="graph-nomatch" id="graph-nomatch" hidden>
          <div class="graph-nomatch-head" id="graph-nomatch-head"></div>
          <div class="graph-nomatch-sub">The graph is behind this — clear the search to bring it back.</div>
        </div>
      </div>
      <div class="graph-rail" id="graph-rail">
        <button class="graph-rail-close" id="graph-rail-close" aria-label="Close details">&times;</button>
        <div class="group-label">Selected</div>
        <h2 id="graph-sel-name">Nothing yet</h2>
        <div class="sub" id="graph-sel-sub">${esc(plural(nodes.length, "page"))} · ${esc(plural(links.length, "link"))}${esc(truncated)}</div>
        <p class="why" id="graph-sel-why">Select a node to inspect it here; press Enter or
          double-click it to open the page. Neighbours are listed below and the graph
          dims everything else.</p>
        <div id="graph-sel-box" hidden>
          <div class="group-label">Neighbours</div>
          <div class="neighbours" id="graph-neighbours"></div>
          <a class="btn" id="graph-open" href="#">Open page</a>
        </div>
      </div>
    </div>`)) return;

    const svg = $("graph-svg");
    {
      const rect = svg.getBoundingClientRect();
      W = Math.max(320, Math.round(rect.width));
      H = Math.max(320, Math.round(rect.height));
      const scale = Math.min(W, H) / 640;
      repulse = 2600 * scale * scale;
      springLen = 90 * scale;
      gravity = 0.004 / scale;
    }
    seed();

    // Retained DOM instead of per-frame innerHTML: interaction needs stable
    // elements to drag, hover, and filter, and attribute updates are cheaper
    // than reparsing the world anyway.
    const SVGNS = "http://www.w3.org/2000/svg";
    const mk = (tag, attrs) => {
      const el = document.createElementNS(SVGNS, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      return el;
    };
    const edgeEls = links.map(([a, b]) => {
      const el = mk("line", { stroke: "var(--border)", "stroke-width": "1" });
      el._a = a; el._b = b;
      svg.appendChild(el);
      return el;
    });
    // position() runs every frame for every node, and used to find each node's
    // circles and label with querySelector -- three lookups a node, ~1,800 a
    // frame at 600 nodes. The elements are fixed at creation, so they are kept:
    // the dot and the label for good, the halo while its node is selected.
    const dotEls = [], haloEls = [], textEls = [];
    const nodeEls = nodes.map((n, i) => {
      const g = mk("g", { class: "graph-node", "data-i": i, tabindex: "0" });
      g.setAttribute("aria-label", `${n.title || n.slug} (${n.type})`);
      const c = mk("circle", { class: "graph-dot", r: r(n),
        fill: hue[n.type] || "var(--ink-dim)", opacity: "0.85" });
      const title = mk("title", {});
      title.textContent = `${n.title || n.slug} (${n.type}, ${n.links} inbound)`;
      c.appendChild(title);
      g.appendChild(c);
      dotEls[i] = c;
      haloEls[i] = null;
      textEls[i] = null;
      if (n.links >= 2 || nodes.length <= 30) {
        const t = mk("text", { "font-size": "11.5", fill: "var(--ink-dim)" });
        t.textContent = n.slug;
        g.appendChild(t);
        textEls[i] = t;
      }
      svg.appendChild(g);
      return g;
    });

    const position = () => {
      for (const el of edgeEls) {
        el.setAttribute("x1", pts[el._a].x.toFixed(1));
        el.setAttribute("y1", pts[el._a].y.toFixed(1));
        el.setAttribute("x2", pts[el._b].x.toFixed(1));
        el.setAttribute("y2", pts[el._b].y.toFixed(1));
      }
      for (let i = 0; i < pts.length; i++) {
        const x = pts[i].x.toFixed(1), y = pts[i].y.toFixed(1);
        dotEls[i].setAttribute("cx", x);
        dotEls[i].setAttribute("cy", y);
        const halo = haloEls[i];
        if (halo) {
          halo.setAttribute("cx", x);
          halo.setAttribute("cy", y);
        }
        const t = textEls[i];
        if (t) {
          t.setAttribute("x", (pts[i].x + radiusOf(i) + 6).toFixed(1));
          t.setAttribute("y", (pts[i].y + 4).toFixed(1));
        }
      }
    };

    // ---- selection --------------------------------------------------------
    // Selecting is not navigating: the rail inspects a node, and opening its
    // page is a separate, explicit act. The old click-to-open survives as
    // double-click, which is what "I meant it" looks like on a canvas.
    let selected = -1;
    const radiusOf = (i) => (i === selected ? 13 : r(nodes[i]));

    const paintSelection = () => {
      nodeEls.forEach((g, i) => {
        const on = i === selected;
        const near = selected < 0 || on || neighbors[selected].has(i);
        g.classList.toggle("graph-dim", !near);
        dotEls[i].setAttribute("r", radiusOf(i));
        let halo = haloEls[i];
        if (on && !halo) {
          halo = mk("circle", { class: "graph-halo",
            fill: hue[nodes[i].type] || "var(--ink-dim)", opacity: "0.14" });
          g.insertBefore(halo, g.firstChild);
          haloEls[i] = halo;
        } else if (!on && halo) {
          halo.remove();
          haloEls[i] = halo = null;
        }
        if (halo) halo.setAttribute("r", radiusOf(i) + 7);
        const t = textEls[i];
        if (t) {
          t.setAttribute("font-size", on ? "13" : "11.5");
          t.setAttribute("font-weight", on ? "600" : "400");
          t.setAttribute("fill", on ? "var(--ink)" : "var(--ink-dim)");
        }
      });
      for (const el of edgeEls) {
        const hot = selected >= 0 && (el._a === selected || el._b === selected);
        el.classList.toggle("graph-hot", hot);
        el.classList.toggle("graph-dim", selected >= 0 && !hot);
      }
      position();
    };

    const root = svg.closest(".graph-view");
    const rail = {
      name: $("graph-sel-name"), sub: $("graph-sel-sub"), why: $("graph-sel-why"),
      box: $("graph-sel-box"), list: $("graph-neighbours"), open: $("graph-open"),
    };
    const select = (i) => {
      selected = i;
      paintSelection();
      const n = nodes[i];
      rail.name.textContent = n.title || n.slug;
      rail.sub.textContent = `${n.type} · ${plural(neighbors[i].size, "link")}`;
      rail.why.textContent = neighbors[i].size
        ? "Its neighbours are listed below; everything else is dimmed."
        : "Nothing links to this page and it links to nothing — usually worth a look.";
      rail.list.innerHTML = [...neighbors[i]].map((j) =>
        `<a href="#/page/${encodeURIComponent(nodes[j].slug)}">${typeDot(nodes[j].type)}<span>${esc(nodes[j].title || nodes[j].slug)}</span></a>`).join("");
      rail.open.href = `#/page/${encodeURIComponent(n.slug)}`;
      rail.box.hidden = false;
      root.classList.add("graph-has-sel");
      ensureVisible(i);
    };
    const railIdle = {
      name: rail.name.textContent, sub: rail.sub.textContent, why: rail.why.textContent,
    };
    // Back to nothing selected: the canvas undims, the rail returns to its
    // opening text, and below 900px the bottom sheet goes away with it.
    const deselect = () => {
      if (selected < 0) return;
      selected = -1;
      paintSelection();
      rail.name.textContent = railIdle.name;
      rail.sub.textContent = railIdle.sub;
      rail.why.textContent = railIdle.why;
      rail.box.hidden = true;
      root.classList.remove("graph-has-sel");
    };
    const openPage = (i) => { location.hash = "#/page/" + encodeURIComponent(nodes[i].slug); };

    position();

    // The layout settles across animation frames rather than blocking the main
    // thread, and interactions re-arm it so the graph keeps moving after a drag.
    //
    // alpha is the simulation's temperature: it scales every force and decays
    // toward rest on its own. It replaces a countdown of remaining iterations
    // that also *was* the force scale, which coupled two things that want
    // opposite behaviour -- a short re-arm after a drag left alpha at the floor,
    // so the layout crawled for four frames and stopped. A node let go mid-flight
    // simply stayed where it was dropped, which is the freeze this fixes: the
    // temperature now comes back up on release and decays from there.
    // Decay is set so a run from full heat to rest is ~260 iterations, which is
    // the iteration count the layout was tuned against; the release and drag
    // temperatures then fall out of it as fractions of that run. From a release
    // at 0.55 the graph re-settles over about a second -- long enough to read as
    // motion, short enough that nobody waits for it.
    const ALPHA_MIN = 0.02, ALPHA_DECAY = 0.985;
    const ALPHA_START = 1, ALPHA_RELEASE = 0.55, ALPHA_DRAG = 0.3, ALPHA_RESCALE = 0.7;
    let alpha = 0;
    let settling = false;
    let autoFitted = false;
    // The first layout runs hot -- ten iterations a frame -- because nobody is
    // watching yet and a graph that arrives already arranged beats one that
    // visibly untangles itself. Afterwards three is the budget: enough to
    // converge in about half a second, few enough that an O(n^2) repulsion pass
    // over a 300-node graph does not eat the frame the drag is being drawn in.
    // A frame's budget is the repulsion pass, O(n^2) a step, so the first run
    // takes fewer steps a frame on a big graph rather than hold the main thread:
    // ten up to ~385 nodes, four at 600.
    let stepsPerFrame = Math.max(3, Math.min(10, Math.floor(1500000 / (nodes.length * nodes.length))));
    // Reduced motion: the layout is not animated at all. Every settle runs to
    // rest in one synchronous burst, so the graph is drawn once, already
    // arranged, and a drag or a reset moves things by one jump instead of a
    // second of drifting. The cost is the same ticks the animation would run,
    // spent before the next paint instead of across the next sixty.
    const relax = () => {
      while (alpha > ALPHA_MIN) { tick(alpha); alpha *= ALPHA_DECAY; }
    };
    const rested = () => {
      settling = false;
      stepsPerFrame = 3;
      if (!autoFitted) { autoFitted = true; fitView(); }
    };
    const settle = () => {
      if (!view.current()) { settling = false; return; }
      for (let i = 0; i < stepsPerFrame && alpha > ALPHA_MIN; i++) {
        tick(alpha);
        alpha *= ALPHA_DECAY;
      }
      position();
      if (alpha <= ALPHA_MIN) { rested(); return; }
      requestAnimationFrame(settle);
    };
    const reheat = (target) => {
      alpha = Math.max(alpha, target);
      if (REDUCED.matches) {
        relax();
        position();
        if (!settling) rested();
        return;
      }
      if (!settling) { settling = true; requestAnimationFrame(settle); }
    };

    // --- pan & zoom -------------------------------------------------------
    const vb = { x: 0, y: 0, w: W, h: H };
    const zoomLabel = $("graph-zoom-level");
    const applyVB = () => {
      svg.setAttribute("viewBox", `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
      zoomLabel.textContent = Math.round((W / vb.w) * 100) + "%";
    };
    applyVB();
    // Bring a node back inside the viewBox: the canvas gets shorter when the
    // bottom sheet opens, and a focused node can be anywhere.
    const ensureVisible = (i) => {
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const pad = 24 * (vb.w / rect.width);
      const p = pts[i];
      const x0 = vb.x, y0 = vb.y;
      if (p.x < vb.x + pad) vb.x = p.x - pad;
      else if (p.x > vb.x + vb.w - pad) vb.x = p.x + pad - vb.w;
      if (p.y < vb.y + pad) vb.y = p.y - pad;
      else if (p.y > vb.y + vb.h - pad) vb.y = p.y + pad - vb.h;
      if (vb.x !== x0 || vb.y !== y0) applyVB();
    };
    // The canvas also changes height when that sheet opens and closes, and on
    // any window resize. Keeping the viewBox's aspect equal to the element's
    // keeps the picture at its scale: left alone, the browser letterboxes the
    // old box into the new one and shrinks the whole layout to fit.
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => {
        const rect = svg.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        vb.h = vb.w * (rect.height / rect.width);
        applyVB();
        if (selected >= 0) ensureVisible(selected);
      });
      ro.observe(svg);
      onViewCleanup(() => ro.disconnect());
    }
    // fitView fills the canvas by spreading the layout, never by zooming the
    // camera: nodes move apart while circles and labels keep their natural
    // size. Zooming in to fill made 19 nodes look like beach balls; leaving
    // the settled cluster alone left 80% of a big screen empty.
    const bounds = () => {
      let m = null;
      pts.forEach((p, i) => {
        if (nodeEls[i].classList.contains("graph-hidden")) return;
        if (!m) m = { x0: p.x, x1: p.x, y0: p.y, y1: p.y };
        m.x0 = Math.min(m.x0, p.x); m.x1 = Math.max(m.x1, p.x);
        m.y0 = Math.min(m.y0, p.y); m.y1 = Math.max(m.y1, p.y);
      });
      return m;
    };
    const fitView = () => {
      let m = bounds();
      if (!m) return;
      // 150px of right margin leaves room for the labels hanging off nodes;
      // the growth cap keeps a near-degenerate layout from being flung to
      // the corners.
      let s = Math.min(6,
        (W - 60 - 150) / Math.max(1, m.x1 - m.x0),
        (H - 60) / Math.max(1, m.y1 - m.y0));
      // Shrinking is allowed too (leaving full screen), but never below the
      // spacing floor that keeps nodes apart; the camera absorbs the rest.
      if (s < 1) {
        s = Math.max(s, (40 * Math.sqrt(pts.length)) /
          Math.max(1, m.x1 - m.x0, m.y1 - m.y0));
      }
      const grow = Math.abs(s - 1) > 0.02 ? s : 1;
      const cx = (m.x0 + m.x1) / 2, cy = (m.y0 + m.y1) / 2;
      for (const p of pts) {
        // Center the content box, not the node box: labels hang 150px off
        // the right, so the node cloud sits 65px left of center.
        p.x = W / 2 - 65 + (p.x - cx) * grow;
        p.y = H / 2 + (p.y - cy) * grow;
      }
      if (grow !== 1) {
        // Keep the physics in equilibrium at the rescaled spacing
        // (radius ~ (repulse/gravity)^(1/3)), or the relaxation pass
        // below would simply undo the rescale.
        repulse *= grow * grow;
        springLen *= grow;
        gravity /= grow;
      }
      // Reduced motion relaxes now, so the camera below frames the final layout
      // rather than the one the rescale left behind.
      if (REDUCED.matches) { alpha = Math.max(alpha, ALPHA_RESCALE); relax(); }
      position();
      m = bounds();
      const bx = m.x0 - 20, by = m.y0 - 20;
      const bw = m.x1 - m.x0 + 170, bh = m.y1 - m.y0 + 40;
      if (bw <= W && bh <= H) {
        vb.x = 0; vb.y = 0; vb.w = W; vb.h = H;
      } else {
        // Still oversized (the spacing floor refused to shrink further):
        // the camera frames it instead.
        vb.x = bx; vb.y = by;
        vb.w = Math.max(320, bw);
        vb.h = Math.max(240, bh);
      }
      applyVB();
      // Uniform rescaling magnifies the old layout's irregularities: let
      // the simulation relax into even spacing at the new scale.
      if (!REDUCED.matches) reheat(ALPHA_RESCALE);
    };
    // Last, because with reduced motion this runs the whole layout and then
    // fitView before returning, and both need everything above.
    reheat(ALPHA_START);
    const toSVG = (e) => {
      const rect = svg.getBoundingClientRect();
      return {
        x: vb.x + ((e.clientX - rect.left) / rect.width) * vb.w,
        y: vb.y + ((e.clientY - rect.top) / rect.height) * vb.h,
      };
    };
    // zoomBy scales the viewBox about an anchor point: the cursor for wheel
    // zoom, the canvas center for the toolbar buttons.
    const zoomBy = (scale, ax, ay) => {
      const next = Math.min(W * 3, Math.max(W / 8, vb.w * scale));
      const f = next / vb.w;
      vb.x = ax - (ax - vb.x) * f;
      vb.y = ay - (ay - vb.y) * f;
      vb.w *= f; vb.h *= f;
      applyVB();
    };
    svg.addEventListener("wheel", (e) => {
      e.preventDefault();
      const p = toSVG(e);
      zoomBy(e.deltaY > 0 ? 1.12 : 1 / 1.12, p.x, p.y);
    }, { passive: false });
    $("graph-zoom-in").addEventListener("click", () =>
      zoomBy(1 / 1.35, vb.x + vb.w / 2, vb.y + vb.h / 2));
    $("graph-zoom-out").addEventListener("click", () =>
      zoomBy(1.35, vb.x + vb.w / 2, vb.y + vb.h / 2));
    $("graph-reset").addEventListener("click", fitView);

    // Full screen wraps the toolbar too, so filtering and zooming keep
    // working inside it. Native fullscreen when the environment allows it;
    // a fixed overlay covering the window when it doesn't (embedded panes
    // deny the Fullscreen API). Either way the canvas is re-measured and
    // the layout re-fitted to the new geometry.
    const wrap = $("graph-wrap");
    const isFull = () => !!document.fullscreenElement || wrap.classList.contains("graph-fs");
    const resync = () => {
      const fb = $("graph-full");
      fb.innerHTML = isFull() ? iconMin : iconMax;
      fb.title = isFull() ? "Exit full screen" : "Full screen";
      fb.setAttribute("aria-label", fb.title);
      const rect = svg.getBoundingClientRect();
      W = Math.max(320, Math.round(rect.width));
      H = Math.max(320, Math.round(rect.height));
      fitView();
    };
    const enterOverlay = () => {
      if (isFull()) return;
      wrap.classList.add("graph-fs");
      resync();
    };
    $("graph-full").addEventListener("click", () => {
      if (document.fullscreenElement) { document.exitFullscreen(); return; }
      if (wrap.classList.contains("graph-fs")) {
        wrap.classList.remove("graph-fs");
        resync();
        return;
      }
      wrap.requestFullscreen().catch(enterOverlay);
      // Some embedded panes leave the fullscreen promise forever pending
      // instead of rejecting; fall back if nothing materializes.
      setTimeout(enterOverlay, 400);
    });
    const onFullscreen = () => {
      if (!view.current()) {
        document.removeEventListener("fullscreenchange", onFullscreen);
        return;
      }
      resync();
    };
    document.addEventListener("fullscreenchange", onFullscreen);
    const onEsc = (e) => {
      if (!view.current()) {
        document.removeEventListener("keydown", onEsc);
        return;
      }
      if (e.key !== "Escape") return;
      if (wrap.classList.contains("graph-fs")) {
        wrap.classList.remove("graph-fs");
        resync();
      } else if (selected >= 0) {
        deselect();
      }
    };
    document.addEventListener("keydown", onEsc);

    // --- drag (nodes) and pan (background) --------------------------------
    // One pointer state machine; a press that never travels is a click and
    // opens the page, so navigation survives the drag handlers.
    let drag = null;
    svg.addEventListener("pointerdown", (e) => {
      const g = e.target.closest("g.graph-node");
      const p = toSVG(e);
      drag = g
        ? { i: Number(g.dataset.i), moved: 0, vx: 0, vy: 0 }
        : { pan: { x: vb.x, y: vb.y }, from: { cx: e.clientX, cy: e.clientY }, moved: 0 };
      if (g) pts[drag.i].pinned = true;
      drag.last = p;
      // Capture keeps the gesture alive when the pointer outruns the node, and
      // is best effort: it throws when the id names no active pointer, and a
      // drag that cannot be captured should still track normally rather than
      // abandon the state it just built.
      try { svg.setPointerCapture(e.pointerId); } catch { /* tracks without it */ }
    });
    svg.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const p = toSVG(e);
      if (drag.i !== undefined) {
        const dx = p.x - drag.last.x, dy = p.y - drag.last.y;
        drag.moved += Math.hypot(dx, dy);
        // Pointer velocity, smoothed over the last few moves so a throw is
        // judged on the gesture rather than on whichever single event happened
        // to land last -- a pointer that stops dead before lifting should not
        // fling, and one still travelling should.
        drag.vx = drag.vx * 0.6 + dx * 0.4;
        drag.vy = drag.vy * 0.6 + dy * 0.4;
        pts[drag.i].x = p.x;
        pts[drag.i].y = p.y;
        drag.last = p;
        position();
        // Enough to keep neighbours following the node while it moves, but
        // below the temperature a release re-arms: letting go should visibly
        // hand the node back to the layout, not continue what was already
        // happening.
        // Reduced motion skips this: the neighbours would have to jump to a new
        // rest on every pointer event. They settle once, when the node is let go.
        if (!REDUCED.matches) reheat(ALPHA_DRAG);
      } else {
        const rect = svg.getBoundingClientRect();
        vb.x = drag.pan.x - ((e.clientX - drag.from.cx) / rect.width) * vb.w;
        vb.y = drag.pan.y - ((e.clientY - drag.from.cy) / rect.height) * vb.h;
        drag.moved += Math.abs(e.movementX) + Math.abs(e.movementY);
        applyVB();
      }
    });
    const endDrag = () => {
      if (!drag) return;
      if (drag.i !== undefined) {
        const p = pts[drag.i];
        p.pinned = false;
        // Hand the gesture's momentum to the node so it carries on for a
        // moment instead of stopping the instant the finger lifts. Capped at
        // the same per-tick travel the integrator allows, so a violent flick
        // cannot launch a node across the canvas.
        // Reduced motion carries nothing: the node stops where it was let go.
        p.vx = REDUCED.matches ? 0 : Math.max(-8, Math.min(8, drag.vx));
        p.vy = REDUCED.matches ? 0 : Math.max(-8, Math.min(8, drag.vy));
        // The release is what needs the heat: until now nothing re-armed the
        // simulation here, so a node let go simply stayed where it was dropped
        // and the graph around it never re-settled.
        reheat(ALPHA_RELEASE);
        // A press that never travels is a click, so navigation survives the
        // drag handlers -- but it selects rather than leaves the graph.
        if (drag.moved < 3) select(drag.i);
      } else if (drag.moved < 3) {
        // A press on empty canvas that never travels is a click on nothing, which
        // lets go of the selection -- and, below 900px, closes the bottom sheet.
        deselect();
      }
      drag = null;
    };
    svg.addEventListener("pointerup", endDrag);
    svg.addEventListener("pointercancel", endDrag);
    svg.addEventListener("dblclick", (e) => {
      const g = e.target.closest("g.graph-node");
      if (g) openPage(Number(g.dataset.i));
    });
    // Focusing a node selects it, so Enter on a focused node is Enter on a
    // selected one: it opens the page. Double-click is the pointer's way to say
    // the same thing, and a keyboard has no double-click.
    // quiet stops the focus the close button hands back from selecting again.
    let quiet = false;
    for (const g of nodeEls) {
      g.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || e.repeat) return;
        const i = Number(g.dataset.i);
        if (selected === i) { e.preventDefault(); openPage(i); } else select(i);
      });
      g.addEventListener("focus", () => { if (!quiet) select(Number(g.dataset.i)); });
    }
    $("graph-rail-close").addEventListener("click", () => {
      const i = selected;
      deselect();
      if (i >= 0) { quiet = true; nodeEls[i].focus(); quiet = false; }
    });

    // --- hover: light the neighborhood, dim the rest ----------------------
    // Only while nothing is selected: a selection is a standing answer, and a
    // passing cursor must not overwrite it.
    svg.addEventListener("pointerover", (e) => {
      if (selected >= 0) return;
      const g = e.target.closest("g.graph-node");
      if (!g) return;
      const i = Number(g.dataset.i);
      nodeEls.forEach((el, j) =>
        el.classList.toggle("graph-dim", j !== i && !neighbors[i].has(j)));
      for (const el of edgeEls) {
        const hot = el._a === i || el._b === i;
        el.classList.toggle("graph-dim", !hot);
        el.classList.toggle("graph-hot", hot);
      }
    });
    svg.addEventListener("pointerout", (e) => {
      if (selected >= 0) return;
      if (!e.target.closest("g.graph-node")) return;
      for (const el of [...nodeEls, ...edgeEls]) el.classList.remove("graph-dim", "graph-hot");
    });

    // --- filters: page type, and finding by name --------------------------
    // Finding a page in a graph is not the same as filtering one. Dimming the
    // canvas answers "is it here" but leaves "where" to the eye, which on a
    // dense graph means hunting for an ember ring among two hundred dots. So
    // the field opens a ranked list: the answer is readable as text, and the
    // canvas filtering happens alongside it rather than instead of it.
    //
    // Both filters still resolve in one pass, because they answer to the same
    // pixels: a type switched off and a node the search did not reach are the
    // same "not on screen right now", and two handlers each setting the class
    // from its own half of the state meant whichever ran last won.
    const hidden = new Set();
    let findText = "";
    let withNeighbours = true;
    let hops = 1;
    let panelOpen = false;
    let cursor = 0;
    let results = [];

    const degree = (i) => neighbors[i].size;

    // Where the query first appears in anything a reader can see of a node --
    // its title, its slug, or its type, so "concept" narrows the way the legend
    // does. -1 for no match. Position rather than a boolean because it is also
    // the ranking key: a page whose name STARTS with the word is the one being
    // looked for far more often than one that merely contains it.
    const matchPos = (i) => {
      if (!findText) return -1;
      const n = nodes[i];
      let best = -1;
      for (const field of [n.title || "", n.slug, n.type || ""]) {
        const at = field.toLowerCase().indexOf(findText);
        if (at >= 0 && (best < 0 || at < best)) best = at;
      }
      return best;
    };
    const matchesFind = (i) => matchPos(i) >= 0;

    // What the panel lists. With no query it is the way in to an unfamiliar
    // graph: the best-connected pages, which are the ones worth reading first.
    // With one it is the matches, nearest-first.
    const rankResults = () => {
      const live = nodes.map((_, i) => i).filter((i) => !hidden.has(nodes[i].type));
      if (!findText) {
        return live.sort((a, b) => degree(b) - degree(a) || byTitle(nodes[a], nodes[b])).slice(0, 6);
      }
      return live.filter(matchesFind)
        .sort((a, b) => matchPos(a) - matchPos(b) || degree(b) - degree(a)
          || byTitle(nodes[a], nodes[b]))
        .slice(0, 8);
    };

    // The matched run, marked. Indices are computed on the raw string and the
    // escaping happens per run, so they cannot desynchronize the way they would
    // if the string were escaped first and searched afterwards.
    const markMatch = (text) => {
      if (!findText) return esc(text);
      const at = text.toLowerCase().indexOf(findText);
      if (at < 0) return esc(text);
      return esc(text.slice(0, at))
        + `<mark class="graph-hit">${esc(text.slice(at, at + findText.length))}</mark>`
        + esc(text.slice(at + findText.length));
    };

    const panel = $("graph-panel");
    const findBox = $("graph-find");
    const list = $("graph-results");

    const renderPanel = () => {
      results = rankResults();
      if (cursor >= results.length) cursor = 0;
      const label = findText ? plural(results.length, "matching page") : "Most connected";
      if (findText && !results.length) {
        // Name-only search coming up empty is the moment people learn that it
        // is name-only, so the way to the full-text search is the answer here
        // rather than a suggestion tucked under one.
        list.innerHTML = `<div class="graph-panel-label">0 matching pages</div>
          <div class="graph-nohit">
            <div class="graph-nohit-line">No page name matches “${esc(findText)}”.</div>
            <button class="graph-nohit-btn" id="graph-fulltext">Search every page for
              “${esc(findText)}”<kbd>⌘K</kbd></button>
          </div>`;
        $("graph-fulltext").addEventListener("click", () => {
          closeGraphPanel();
          openPalette(findText);
        });
        findBox.removeAttribute("aria-activedescendant");
        return;
      }
      list.innerHTML = `<div class="graph-panel-label">${esc(label)}</div>` + results.map((i, k) => {
        const n = nodes[i];
        return `<div class="graph-row${k === cursor ? " graph-row-on" : ""}" role="option"
          id="graph-opt-${k}" aria-selected="${k === cursor}" data-k="${k}">
          <span class="dot dot-7 t-${esc(n.type)}" aria-hidden="true"></span>
          <span class="graph-row-name">${markMatch(n.title || n.slug)}</span>
          <span class="graph-row-meta">${esc(n.type)} · ${degree(i)}</span>
        </div>`;
      }).join("");
      findBox.setAttribute("aria-activedescendant", results.length ? `graph-opt-${cursor}` : "");
      for (const row of list.querySelectorAll(".graph-row")) {
        row.addEventListener("mouseenter", () => { cursor = Number(row.dataset.k); paintCursor(); });
        row.addEventListener("click", () => commitCursor());
      }
    };

    // Moving the cursor repaints two attributes rather than the list: a
    // re-render would drop the row the pointer is over out from under it.
    const paintCursor = () => {
      for (const row of list.querySelectorAll(".graph-row")) {
        const on = Number(row.dataset.k) === cursor;
        row.classList.toggle("graph-row-on", on);
        row.setAttribute("aria-selected", String(on));
      }
      findBox.setAttribute("aria-activedescendant", results.length ? `graph-opt-${cursor}` : "");
    };
    const commitCursor = () => {
      const i = results[cursor];
      if (i === undefined) return;
      select(i);
      closeGraphPanel();
    };

    const openGraphPanel = () => {
      if (panelOpen) return;
      panelOpen = true;
      panel.hidden = false;
      $("graph-search-field").classList.add("graph-field-open");
      findBox.setAttribute("aria-expanded", "true");
      renderPanel();
      applyFilters();
    };
    const closeGraphPanel = () => {
      if (!panelOpen) return;
      panelOpen = false;
      panel.hidden = true;
      $("graph-search-field").classList.remove("graph-field-open");
      findBox.setAttribute("aria-expanded", "false");
      // The query and its filtering survive the panel closing -- that is what
      // the pill is for -- so only the list goes away.
      applyFilters();
    };

    const applyFilters = () => {
      const typeOK = (i) => !hidden.has(nodes[i].type);
      const isMatch = nodes.map((_, i) => typeOK(i) && matchesFind(i));
      const matchCount = isMatch.filter(Boolean).length;
      const blank = Boolean(findText) && matchCount === 0;

      // Neighbours of a match are kept as context, not as results. That is the
      // whole point of searching a graph rather than a list: the answer to
      // "what does this concept touch" is the ring around it, and hiding
      // everything but the matches themselves leaves a scatter of dots with no
      // relationships left to read. Two hops reaches what those touch in turn.
      const keep = nodes.map((_, i) => isMatch[i]);
      if (findText && withNeighbours) {
        for (let h = 0; h < hops; h++) {
          const front = keep.slice();
          front.forEach((on, i) => {
            if (on) for (const j of neighbors[i]) if (typeOK(j)) keep[j] = true;
          });
        }
      }

      nodeEls.forEach((el, i) => {
        // A query that matches nothing greys the whole graph instead of
        // emptying it: an empty rectangle reads as a broken view.
        el.classList.toggle("graph-hidden", !typeOK(i) || (Boolean(findText) && !blank && !keep[i]));
        el.classList.toggle("graph-match", !blank && Boolean(findText) && isMatch[i]);
        el.classList.toggle("graph-context", !blank && Boolean(findText) && keep[i] && !isMatch[i]);
      });
      for (const el of edgeEls) {
        const a = el._a, b = el._b;
        const live = typeOK(a) && typeOK(b) && (!findText || blank || (keep[a] && keep[b]));
        el.classList.toggle("graph-hidden", !live);
        // Its own class, not graph-hot: hover owns that one and clears it on
        // pointerout, which would wipe the find highlight on the way past.
        el.classList.toggle("graph-find-edge",
          live && !blank && Boolean(findText) && (isMatch[a] || isMatch[b]));
      }
      $("graph-svg").classList.toggle("graph-blank", blank);
      const nomatch = $("graph-nomatch");
      nomatch.hidden = !blank;
      if (blank) $("graph-nomatch-head").textContent = `No page name matches “${findText}”`;

      // The count lives in the field, so it costs no width when there is no
      // query to count.
      const count = $("graph-find-count");
      count.textContent = !findText ? "" : matchCount === 0 ? "no matches"
        : `${matchCount} of ${nodes.length}`;
      count.classList.toggle("graph-find-none", blank);
      $("graph-find-clear").hidden = !findText;
      $("graph-find-slash").hidden = Boolean(findText) || document.activeElement === findBox;

      // Each chip says what the query left it, so the filter's bite per type is
      // visible rather than inferred from the canvas.
      for (const el of document.querySelectorAll("[data-count-for]")) {
        const t = el.dataset.countFor;
        if (!findText) { el.textContent = String(typeCounts[t]); continue; }
        const shown = nodes.reduce((n, x, i) => n + (x.type === t && !blank && keep[i] ? 1 : 0), 0);
        el.textContent = `${shown}/${typeCounts[t]}`;
      }

      // A dimmed graph with no panel over it has to say why it is dimmed.
      const pill = $("graph-pill");
      const shownTotal = nodes.filter((_, i) => !nodeEls[i].classList.contains("graph-hidden")).length;
      // Not while nothing matched: the overlay on the canvas already says so,
      // and a pill reading "showing 25 of 25" beside it would be contradicting
      // it -- the nodes are all still drawn, which is the point, but none of
      // them is an answer.
      if (findText && !panelOpen && !blank) {
        pill.hidden = false;
        pill.innerHTML = `<span>Showing ${shownTotal} of ${nodes.length} pages${
          withNeighbours && matchCount
            ? ` — ${matchCount} matched, rest are links` : ""}</span>
          <button class="graph-pill-x" id="graph-pill-x" aria-label="Clear the search">&times;</button>`;
        $("graph-pill-x").addEventListener("click", clearFind);
      } else {
        pill.hidden = true;
      }
      return matchCount;
    };

    function clearFind() {
      findBox.value = "";
      findText = "";
      cursor = 0;
      closeGraphPanel();
      renderPanel();
      applyFilters();
    }

    for (const b of document.querySelectorAll(".graph-legend [data-type]")) {
      // CSSOM, not a style attribute: the CSP (style-src 'self') refuses
      // inline style attributes.
      b.style.borderColor = hue[b.dataset.type] || "var(--border)";
      b.addEventListener("click", () => {
        const t = b.dataset.type;
        hidden.has(t) ? hidden.delete(t) : hidden.add(t);
        b.setAttribute("aria-pressed", String(!hidden.has(t)));
        b.classList.toggle("graph-off", hidden.has(t));
        if (panelOpen) renderPanel();
        applyFilters();
      });
    }

    let findTimer = null;
    const runFind = () => {
      findText = findBox.value.trim().toLowerCase();
      cursor = 0;
      renderPanel();
      applyFilters();
    };
    findBox.addEventListener("input", () => {
      // Debounced: the work is a rank plus O(nodes + edges) class toggles --
      // cheap, but a keystroke should not wait on the frame before it.
      clearTimeout(findTimer);
      findTimer = setTimeout(runFind, 120);
    });
    findBox.addEventListener("focus", () => { $("graph-find-slash").hidden = true; openGraphPanel(); });
    findBox.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        // Stopped here so it never reaches the document handler, which would
        // leave full screen instead of clearing the box.
        e.stopPropagation();
        if (findBox.value) { clearTimeout(findTimer); clearFind(); }
        else closeGraphPanel();
        findBox.blur();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!results.length) return;
        e.preventDefault();
        openGraphPanel();
        cursor = (cursor + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
        paintCursor();
        list.querySelector(".graph-row-on")?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(findTimer);
        runFind();
        commitCursor();
      }
    });
    $("graph-find-clear").addEventListener("click", () => { clearFind(); findBox.focus(); });

    // Clicking away closes the panel and keeps the filtering, which is the
    // moment the pill has to appear.
    const onDocDown = (e) => {
      if (!panelOpen) return;
      if (e.target.closest(".graph-search")) return;
      closeGraphPanel();
    };
    document.addEventListener("pointerdown", onDocDown);

    // "/" focuses the field from anywhere on this view, unless the keystroke
    // belongs to something already being typed into.
    const onSlash = (e) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      e.preventDefault();
      findBox.focus();
    };
    document.addEventListener("keydown", onSlash);
    onViewCleanup(() => {
      document.removeEventListener("pointerdown", onDocDown);
      document.removeEventListener("keydown", onSlash);
    });

    const hopToggle = $("graph-hop-toggle");
    const hopSeg = $("graph-hops");
    const paintScope = () => {
      hopToggle.setAttribute("aria-pressed", String(withNeighbours));
      hopToggle.classList.toggle("graph-switch-off", !withNeighbours);
      hopSeg.hidden = !withNeighbours;
      $("graph-scope-hint").hidden = withNeighbours;
    };
    hopToggle.addEventListener("click", () => {
      withNeighbours = !withNeighbours;
      paintScope();
      applyFilters();
    });
    for (const b of hopSeg.querySelectorAll("[data-hops]")) {
      b.addEventListener("click", () => {
        hops = Number(b.dataset.hops);
        for (const other of hopSeg.querySelectorAll("[data-hops]")) {
          other.setAttribute("aria-pressed", String(Number(other.dataset.hops) === hops));
        }
        applyFilters();
      });
    }
    paintScope();
  } catch (err) {
    if (!err.handled) view.done(banner(err));
  }
}

// showBench is what the bench itself is, and what can be done to it as a
// whole. Deletion started out at the foot of Members, which was the wrong
// room: Members is about who may reach this bench, and the one control there
// that destroyed it had nothing to do with the list above it. A page about the
// bench is where someone goes looking for it, and the account sheet is where
// the other two bench-level pages already live.
//
// It opens with the facts that identify the bench, because the slug is what
// deletion asks to have typed back, and reading it off the page you are
// deleting from beats hunting for it in the picker.
async function showBench() {
  const view = beginView("Bench configuration", "bench");
  const bench = currentBench();
  // Deletion asks for the slug typed back, and the server compares it with the
  // bench's own slug, so that is what this page needs -- not the id the UI
  // routes by.
  const benchSlug = bench?.slug ?? "";
  const pages = state.pages.length;
  try {
    // Owner-gated on the server, so a 403 here is expected for an editor and
    // costs them the section rather than the page.
    const publish = await api(`/workspaces/${encodeURIComponent(state.workspace)}/publish`)
      .catch(() => null);
    if (!view.done(`${viewHead("Bench configuration", "bench")}
      <div class="stats n3">
        <div class="stat">
          <div class="stat-label">Name</div>
          <div class="stat-value stat-text">${esc(bench?.name || "This bench")}</div>
        </div>
        <div class="stat">
          <div class="stat-label">Slug</div>
          <div class="stat-value stat-text mono">${esc(bench ? benchRef(bench) : "")}</div>
          <div class="stat-note">org/slug; its id is what URLs and agents use</div>
        </div>
        <div class="stat">
          <div class="stat-label">Pages</div>
          <div class="stat-value">${pages}</div>
          <div class="stat-note">${pages ? "written by past builds" : "nothing built yet"}</div>
        </div>
      </div>

      ${publishPanel(publish)}

      <div class="sec-head"><div class="group-label">Delete this bench</div></div>
      <p class="hint">Removes <strong>${esc(bench?.name || "this bench")}</strong> and
        everything in it — every page, run, review, connector and uploaded document.
        Deleting a single source removes the pages it produced but keeps them
        recoverable for a while; this removes the bench itself, and there is no undo.</p>
      <div class="row">
        <input id="bench-delete-slug" placeholder="type ${esc(benchSlug)} to confirm"
               aria-label="Repeat the bench slug to confirm deletion"
               autocomplete="off" spellcheck="false">
        <button class="btn danger" id="bench-delete" disabled>Delete bench</button>
      </div>
      <div id="bench-delete-note" class="hint" role="status"></div>`)) return;

    wirePublish();

    // Deleting a bench is gated three times over, which is proportionate to it
    // being the one control in the UI that destroys work outright: the server
    // requires an org owner, the button stays disabled until the slug is typed
    // exactly, and the click itself arms before it commits. Typing the name is
    // the gate that actually matters -- it is the only one a person cannot
    // pass by reflex.
    const delBtn = $("bench-delete");
    const delSlug = $("bench-delete-slug");
    const delNote = (msg, isError) => {
      const n = $("bench-delete-note");
      if (n) { n.textContent = msg || ""; n.classList.toggle("error", Boolean(isError)); }
    };
    delSlug.addEventListener("input", () => {
      delBtn.disabled = !benchSlug || delSlug.value.trim() !== benchSlug;
    });
    delBtn.addEventListener("click", async () => {
      if (delBtn.disabled) return;
      if (!armButton(delBtn, "delete")) return;
      delBtn.disabled = true;
      try {
        await api(`/workspaces/${encodeURIComponent(state.workspace)}`,
          { method: "DELETE", body: { slug: delSlug.value.trim() } });
        // The remembered bench no longer exists, so clear it before reloading:
        // boot would otherwise resolve a slug that 404s and land the reader on
        // an error instead of on whatever bench they still have.
        try { localStorage.removeItem(WORKSPACE_KEY); } catch { /* private mode */ }
        location.reload();
      } catch (err) {
        delBtn.disabled = false;
        if (!err.handled) delNote(err.message, true);
      }
    });
  } catch (err) {
    if (!err.handled) view.done(banner(err));
  }
}

// showMembers manages the org behind this bench: who belongs, with what
// role. Owners and instance admins only; everyone else sees the explanation
// rather than a broken form.
async function showMembers() {
  const view = beginView("Members", "members");
  try {
    let members;
    try {
      members = await api(`/workspaces/${encodeURIComponent(state.workspace)}/members`);
    } catch (err) {
      if (err.handled) return;
      view.done(`${viewHead("Members", "members")}<div class="empty">${esc(err.message)}</div>`);
      return;
    }
    const roleSelect = (m) => `<select data-member="${esc(m.userId)}" aria-label="Role for ${esc(m.login)}">
      ${["viewer", "member", "owner"].map((r) =>
        `<option value="${r}" ${m.role === r ? "selected" : ""}>${r}</option>`).join("")}
    </select>`;

    if (!view.done(`${viewHead("Members", "members")}
      <div id="member-note" class="hint" role="status"></div>
      ${members.map((m) => `
        <div class="row">
          <span><strong>${esc(m.login)}</strong>${m.name ? ` <span class="count">${esc(m.name)}</span>` : ""}</span>
          <span>${roleSelect(m)}
            <button class="btn quiet" data-remove="${esc(m.userId)}">remove</button></span>
        </div>`).join("")}
      <label class="group-label" for="member-login">Add a member</label>
      <div class="row">
        <input id="member-login" placeholder="github login" autocomplete="off" spellcheck="false">
        <span>
          <select id="member-role" aria-label="Role for new member">
            <option>viewer</option><option selected>member</option><option>owner</option>
          </select>
          <button class="btn" id="member-add">Add</button>
        </span>
      </div>
`)) return;

    const note = (msg, isError) => {
      const n = $("member-note");
      if (n) { n.textContent = msg; n.classList.toggle("error", Boolean(isError)); }
    };

    for (const sel of document.querySelectorAll("select[data-member]")) {
      sel.addEventListener("change", async () => {
        try {
          await api(`/workspaces/${encodeURIComponent(state.workspace)}/members/${encodeURIComponent(sel.dataset.member)}`,
            { method: "PATCH", body: { role: sel.value } });
          toast("Role updated");
        } catch (err) {
          if (!err.handled) { note(err.message, true); showMembers(); }
        }
      });
    }
    for (const b of document.querySelectorAll("[data-remove]")) {
      once(b, async () => {
        // Removing someone ends their access to the bench at once; a stray
        // click should not do that, so it arms first like every other delete.
        if (!armButton(b, "remove")) return;
        try {
          await api(`/workspaces/${encodeURIComponent(state.workspace)}/members/${encodeURIComponent(b.dataset.remove)}`,
            { method: "DELETE" });
          toast("Member removed");
          showMembers();
        } catch (err) {
          if (!err.handled) note(err.message, true);
        }
      });
    }
    once($("member-add"), async () => {
      const login = $("member-login").value.trim();
      if (!login) return;
      try {
        await api(`/workspaces/${encodeURIComponent(state.workspace)}/members`,
          { method: "POST", body: { login, role: $("member-role").value } });
        toast(`Added ${login}`);
        showMembers();
      } catch (err) {
        if (!err.handled) note(err.message, true);
      }
    });
  } catch (err) {
    if (!err.handled) view.done(banner(err));
  }
}

// showSteering edits the purpose and schema documents: the main lever for
// changing a wiki's character, injected into every prompt from the next run.
// Which agent's instructions are showing. View state, not persisted: most
// people connect one agent once, and the first panel is the common case.
let mcpAgent = "claude-code";

// showMCP is the setup page for reading this bench from an agent. Everything an
// agent needs is here rather than in a README the reader would have to go and
// find: the endpoint of this very instance, the exact command or config for the
// agent doing the connecting, and the key -- which used to require a shell on
// the host running `kiln admin token create`, a step nobody with only a browser
// could take.
//
// The page used to offer one answer, the `kiln mcp` subprocess, which is now
// the answer for exactly one of the four agents below. Serving MCP over HTTP
// made the endpoint the primary way in, and the reader's first question became
// which of the two their agent wants -- so the page asks that first and then
// says one thing.
async function showMCP() {
  const view = beginView("Agent access", "mcp");
  try {
    // Whether keys exist at all is a property of the deployment. With auth
    // disabled there is no identity to attach one to, the token routes are not
    // mounted, and asking for them would surface a bare 404 -- so ask who the
    // caller is first and say the useful thing instead.
    let keys = null, keysErr = "", anonymous = false;
    try {
      const me = await api("/me");
      anonymous = Boolean(me?.anonymous);
    } catch (err) {
      if (err?.handled) return;
      // No /me at all is the same situation from the reader's point of view:
      // this deployment has no accounts, so it has no keys.
      anonymous = true;
    }
    if (!anonymous) {
      try {
        keys = await api("/tokens");
      } catch (err) {
        if (err?.handled) return;
        keysErr = err.message;
      }
    }

    // The id, not the slug: the same slug can exist in two orgs, and an id never
    // means a different bench.
    const ws = state.workspace || "your-bench-id";
    const origin = location.origin;
    const endpoint = `${origin}/mcp`;
    // The key is a placeholder in every snippet on this page. Substituting a
    // real one would put it in the DOM of a page that stays open, and the
    // whole point of showing a key once is that it does not linger.
    const keyish = anonymous ? "" : "kiln_...";

    // Two ways in, and which one an agent can use is not a preference: a
    // connector added in the Claude apps is dialled by Anthropic's servers, so
    // a loopback or private address is unreachable no matter how it is spelled.
    // The panel for each agent says which side of that line it is on rather
    // than offering both and letting the reader find out by failing.
    const remoteReachable = /^https:$/.test(location.protocol);

    const agents = [
      { key: "claude-code", label: "Claude Code" },
      { key: "claude-desktop", label: "Claude Desktop" },
      { key: "claude-web", label: "Claude.ai" },
      { key: "other", label: "Other client" },
    ];

    const desktopConfig = JSON.stringify({
      mcpServers: {
        kiln: {
          command: "kiln",
          args: ["mcp", "--url", origin],
          ...(anonymous ? {} : { env: { KILN_TOKEN: keyish } }),
        },
      },
    }, null, 2);

    const codeCmd = anonymous
      ? `claude mcp add --transport http kiln ${endpoint}`
      : `claude mcp add --transport http kiln ${endpoint} \\\n  --header "Authorization: Bearer ${keyish}"`;

    // Each panel is the whole answer for one agent: what to run or paste, where
    // it goes, and the one caveat that actually bites. Written out rather than
    // generated from a table because the caveats do not rhyme with each other.
    const panels = {
      "claude-code": `
        <p class="hint">Runs on your machine and dials the endpoint itself, so any
          address you can reach works — including this one over plain http.</p>
        <div class="copybox">
          <pre class="mono" id="mcp-snip-claude-code">${esc(codeCmd)}</pre>
          <button class="btn quiet" data-copy="mcp-snip-claude-code">Copy</button>
        </div>
        <p class="hint">Check it with <span class="mono">claude mcp list</span> — the
          entry should read <span class="mono">✔ Connected</span>.</p>`,
      "claude-desktop": `
        <p class="hint">The desktop app's connector list is fetched by Anthropic's
          servers, so it cannot reach a private address. Run kiln as a local
          subprocess instead — no reachable URL, no TLS.</p>
        <p class="hint">Paste into <span class="mono">claude_desktop_config.json</span>
          (<span class="mono">~/Library/Application Support/Claude/</span> on macOS,
          <span class="mono">%APPDATA%\\Claude\\</span> on Windows), then restart the app.</p>
        <div class="copybox">
          <pre class="mono" id="mcp-snip-claude-desktop">${esc(desktopConfig)}</pre>
          <button class="btn quiet" data-copy="mcp-snip-claude-desktop">Copy</button>
        </div>
        <p class="hint"><span class="mono">kiln</span> must be on your
          <span class="mono">PATH</span>, or give an absolute path. Add
          <span class="mono">"--workspace", "${esc(ws)}"</span> (this bench's id) to the args only to
          confine the agent to this bench — without it, it reaches every bench the
          key allows.</p>`,
      "claude-web": `
        <p class="hint"><em>Settings → Connectors → Add custom connector</em>, with this
          endpoint.</p>
        <div class="copybox">
          <pre class="mono" id="mcp-snip-claude-web">${esc(endpoint)}</pre>
          <button class="btn quiet" data-copy="mcp-snip-claude-web">Copy</button>
        </div>
        ${remoteReachable ? "" : `<div class="banner">This page is served over
          <span class="mono">${esc(location.protocol.replace(":", ""))}</span>, and a
          custom connector is fetched by Anthropic's servers over the public internet.
          It will not reach this address. Serve kiln over https on a public name —
          set <span class="mono">public_url</span> behind a terminating proxy — and
          use that origin here.</div>`}
        ${anonymous
          ? `<p class="hint">This instance runs with authentication disabled, so the
             connector needs no credential once it is reachable.</p>`
          : `<p class="hint">Put the key in the dialog's <strong>Request headers</strong>
             section: name <span class="mono">Authorization</span>, value
             <span class="mono">Bearer ${esc(keyish)}</span> — including the word
             <span class="mono">Bearer</span>. That field is in beta; kiln does not
             implement the OAuth flows the other connector auth types need.</p>`}`,
      other: `
        <p class="hint">Anything that speaks Streamable HTTP takes the endpoint
          ${anonymous ? "as it is" : "plus a bearer header"}.</p>
        <div class="copybox">
          <pre class="mono" id="mcp-snip-other">${esc(anonymous
            ? endpoint
            : `${endpoint}\nAuthorization: Bearer ${keyish}`)}</pre>
          <button class="btn quiet" data-copy="mcp-snip-other">Copy</button>
        </div>
        <p class="hint">A client that wants a command rather than a URL — or that runs
          somewhere this address does not resolve — takes the subprocess form under
          Claude Desktop instead. Both run the same tools against the same API.</p>`,
    };

    if (!view.done(`${viewHead("Agent access", "mcp")}
      <p class="hint">Point Claude, or any MCP-capable agent, at this bench so it
        answers from the compiled wiki instead of re-reading your sources.</p>

      <div class="group-label">1 · Endpoint</div>
      <p class="hint">This instance serves MCP over Streamable HTTP. There is nothing
        to enable and nothing to run — the server holding this page is the server an
        agent talks to.</p>
      <div class="copybox">
        <pre class="mono" id="mcp-endpoint">${esc(endpoint)}</pre>
        <button class="btn quiet" data-copy="mcp-endpoint">Copy</button>
      </div>

      <div class="group-label">2 · Your agent</div>
      <div class="pills" role="group" aria-label="Choose an agent">
        ${agents.map((a) => `<button class="pill" data-agent="${a.key}"
          aria-pressed="${mcpAgent === a.key}">${esc(a.label)}</button>`).join("")}
      </div>
      ${agents.map((a) => `<div data-agent-panel="${a.key}"
        ${mcpAgent === a.key ? "" : "hidden"}>${panels[a.key]}</div>`).join("")}

      <div class="group-label">3 · Keys</div>
      ${keys
        ? `<p class="hint">A key reads exactly the benches you do and never changes
             them. It is shown once — kiln stores only a hash — so copy it when it
             appears.</p>
           <input id="mcp-key-name" type="text" placeholder="What is it for? e.g. laptop Claude"
                  aria-label="Key name" maxlength="60">
           ${state.workspace ? `<label class="check">
             <input type="checkbox" id="mcp-key-propose" aria-describedby="mcp-key-propose-hint">
             Can file questions and corrections for review; cannot change pages.
           </label>
           <p class="hint" id="mcp-key-propose-hint">Files into
             <strong>${esc(currentBench()?.name || state.workspace)}</strong> only. A person
             reads everything it files, and only a person can pin a correction.</p>` : ""}
           <div class="meta">
             <button class="btn" id="mcp-key-new">Generate a key</button>
           </div>
           <div id="mcp-key-note" class="hint" role="status"></div>
           <div id="mcp-key-fresh"></div>
           <div id="mcp-keys">${keyRows(keys)}</div>`
        : `<div class="empty">${anonymous
             ? `This instance runs with authentication disabled, so agents connect
                without a key — leave <span class="mono">KILN_TOKEN</span> out of
                the configuration above.`
             : esc(keysErr || "This instance does not issue keys.")}</div>`}

      <div class="group-label">4 · What the agent gets</div>
      <p class="hint">Seven reading tools. <span class="mono">search_wiki</span> and
        <span class="mono">read_page</span> carry most traffic, with
        <span class="mono">wiki_overview</span> for orientation,
        <span class="mono">list_benches</span> and <span class="mono">list_pages</span>
        for enumeration, <span class="mono">page_backlinks</span> for context, and
        <span class="mono">wiki_gaps</span> — which is what lets an agent tell
        <em>"the wiki says nothing about X"</em> from
        <em>"the wiki has not covered X yet"</em>.</p>
      <p class="hint">A key that can file questions and corrections also gets
        <span class="mono">request_gap</span>, <span class="mono">file_question</span> and
        <span class="mono">propose_correction</span>. Everything they send lands under
        Reviews for a person; none of them changes a page.</p>`)) return;

    wireCopyButtons();

    // Switching agents swaps panels rather than re-rendering the view: a key
    // generated a moment ago is sitting in the markup below, shown once, and a
    // re-render would take it away while the reader was still copying it.
    for (const b of document.querySelectorAll("[data-agent]")) {
      b.addEventListener("click", () => {
        mcpAgent = b.dataset.agent;
        for (const p of document.querySelectorAll("[data-agent-panel]")) {
          p.hidden = p.dataset.agentPanel !== mcpAgent;
        }
        for (const other of document.querySelectorAll("[data-agent]")) {
          other.setAttribute("aria-pressed", String(other.dataset.agent === mcpAgent));
        }
      });
    }

    if (!keys) return;

    const note = (msg, isErr) => {
      const n = $("mcp-key-note");
      if (n) { n.textContent = msg || ""; n.classList.toggle("error", Boolean(isErr)); }
    };

    once($("mcp-key-new"), async () => {
      note("");
      try {
        // A filing key is pinned to the bench open now; the server checks that
        // this reader may write to it.
        const propose = Boolean($("mcp-key-propose")?.checked);
        const made = await api("/tokens", {
          method: "POST",
          body: propose
            ? { name: $("mcp-key-name").value, allowPropose: true, workspace: state.workspace }
            : { name: $("mcp-key-name").value },
        });
        $("mcp-key-name").value = "";
        if ($("mcp-key-propose")) $("mcp-key-propose").checked = false;
        // Shown once, in full, with the warning attached to the thing itself
        // rather than to a paragraph above it that has already been read.
        $("mcp-key-fresh").innerHTML = `
          <div class="review key-fresh">
            <strong>${esc(made.name)} — copy it now</strong>
            <div class="hint">This is the only time it is shown. kiln keeps a hash,
              so it cannot be shown again; generate another if it is lost.</div>
            <div class="copybox">
              <pre class="mono" id="mcp-key-plain">${esc(made.token)}</pre>
              <button class="btn quiet" data-copy="mcp-key-plain">Copy</button>
            </div>
          </div>`;
        wireCopyButtons();
        await refreshKeys();
      } catch (err) {
        if (!err.handled) note(err.message, true);
      }
    });

    async function refreshKeys() {
      const rows = await api("/tokens");
      $("mcp-keys").innerHTML = keyRows(rows);
      wireRevoke();
    }

    function wireRevoke() {
      for (const b of document.querySelectorAll("[data-revoke]")) {
        once(b, async () => {
          if (!armButton(b, "revoke")) return;
          try {
            await api(`/tokens/${encodeURIComponent(b.dataset.revoke)}`, { method: "DELETE" });
            toast("Key revoked");
            await refreshKeys();
          } catch (err) {
            if (!err.handled) note(err.message, true);
          }
        });
      }
    }
    wireRevoke();
  } catch (err) {
    if (!err.handled) view.done(banner(err));
  }
}

// keyRows lists live keys. Never the key itself -- only a hash is stored, so
// there is nothing here to leak even if this markup were.
//
// Expiry is an absolute date, not relTime: that renders distance into the past
// and answers "today" for everything still ahead, which for a key a year from
// expiring is the one reading that would alarm someone for no reason.
function keyRows(keys) {
  if (!keys.length) {
    return `<div class="empty">No keys yet. Generate one to connect an agent.</div>`;
  }
  return `<div class="review">${keys.map((k) => `
    <div class="row">
      <span>${esc(k.name)} <span class="count">${esc(keyScopesText(k.scopes))}</span></span>
      <span>
        <span class="count">${k.lastUsed ? `last used ${esc(relTime(k.lastUsed))}` : "never used"}</span>
        ${k.expires ? `<span class="count">expires ${esc(k.expires.slice(0, 10))}</span>` : ""}
        <button class="btn quiet" data-revoke="${esc(k.id)}">revoke</button>
      </span>
    </div>`).join("")}</div>`;
}

// keyScopesText says what a key can do in words. A filing scope arrives as
// "propose:<bench id>", which names the bench by the one handle a reader cannot
// read, so it is shown by the bench's name when this reader can see it.
function keyScopesText(scopes) {
  return (scopes || []).map((s) => {
    if (!s.startsWith("propose:")) return s;
    const id = s.slice("propose:".length);
    const b = state.benches.find((x) => x.id === id);
    return `can file into ${b ? b.name : id}`;
  }).join(", ");
}

// wireCopyButtons binds every [data-copy] to the id it names. Falls back to
// selecting the text when the clipboard is unavailable -- an insecure origin,
// or a browser that refuses -- so the button is never a dead end.
function wireCopyButtons() {
  for (const b of document.querySelectorAll("[data-copy]")) {
    b.addEventListener("click", async () => {
      const src = $(b.dataset.copy);
      if (!src) return;
      try {
        await navigator.clipboard.writeText(src.textContent);
        toast("Copied");
      } catch {
        const range = document.createRange();
        range.selectNodeContents(src);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        toast("Select and copy — this browser blocked the clipboard");
      }
    });
  }
}

async function showSteering() {
  const view = beginView("Steering", "steering");
  try {
    const docs = await api(`/workspaces/${encodeURIComponent(state.workspace)}/steering`);
    const gloss = { purpose: "what this wiki is for and who reads it",
                    schema: "page conventions the builds should follow" };
    const placeholder = {
      purpose: "e.g. Documents the dispatch subsystem for on-call engineers. Assume Go fluency; explain domain terms.",
      schema: "e.g. One entity page per service. Comparisons only for alternatives we actually evaluated.",
    };
    if (!view.done(`${viewHead("Steering", "steering")}
      <p class="view-deck">Standing instructions handed to the agent on every build.
        Edits apply to future builds: steering shapes pages as they are written
        rather than rewriting what is already there.</p>
      ${["purpose", "schema"].map((k) => `
        <div class="steer-card">
          <div class="steer-head">
            <strong>${esc(k)}</strong>
            <span class="gloss">${esc(gloss[k])}</span>
          </div>
          <label class="sr-only" for="steering-${k}">${esc(k)}</label>
          <textarea id="steering-${k}" rows="6" placeholder="${esc(placeholder[k])}">${esc(docs[k] || "")}</textarea>
          <div class="steer-foot">
            <button class="btn" data-steer="${k}">${iconSave}Save ${esc(k)}</button>
            <span class="hint" id="steering-note-${k}" role="status"></span>
          </div>
        </div>`).join("")}`)) return;

    for (const b of document.querySelectorAll("[data-steer]")) {
      once(b, async () => {
        const kind = b.dataset.steer;
        const note = $(`steering-note-${kind}`);
        try {
          await api(`/workspaces/${encodeURIComponent(state.workspace)}/steering/${kind}`,
            { method: "PUT", body: { body: $(`steering-${kind}`).value } });
          note.textContent = "";
          note.classList.remove("error");
          toast(`Saved ${kind} — applies from the next build`);
        } catch (err) {
          if (!err.handled) { note.textContent = err.message; note.classList.add("error"); }
        }
      });
    }
  } catch (err) {
    if (!err.handled) view.done(banner(err));
  }
}

// Snippets arrive with [[[match]]] markers; content is escaped first, so
// swapping the markers for <mark> afterwards cannot introduce markup. Pairwise
// replacement: a stray [[[ in page text stays literal.
const snippetHTML = (s) => esc(s).replace(/\[\[\[([\s\S]*?)\]\]\]/g, "<mark>$1</mark>");

// searchURL is one query string for both consumers of search, so the palette's
// hand-off and the results page can never disagree about what the query meant.
// prefix=1 is the as-you-type contract: the trailing word is still being typed.
const searchURL = (query, limit) =>
  `/workspaces/${encodeURIComponent(state.workspace)}/search?q=${encodeURIComponent(query)}` +
  `&prefix=1${limit ? `&limit=${limit}` : ""}`;

function searchHTML(query, hits) {
  if (!query) {
    return `<h1>Search</h1><div class="empty">Type in the rail's filter box, or press
      ⌘K, to search every page.</div>`;
  }
  return `<h1>Search</h1>
    <p class="hint" id="search-count" role="status">${hits.length} result${hits.length === 1 ? "" : "s"} for
      <strong>${esc(query)}</strong></p>
    <div class="hits">${hits.map((h) => `<div class="hit">
      <a href="#/page/${encodeURIComponent(h.slug)}">${esc(h.title || h.slug)}</a>
      <span class="count"> · ${esc(h.type)}</span>
      ${h.snippet ? `<div class="snippet">${snippetHTML(h.snippet)}</div>` : ""}
    </div>`).join("") || searchEmptyHTML(query)}</div>`;
}

// Words the index throws away. Postgres drops English stop words when it parses
// a query, so a search for one of them is not a search that found nothing -- it
// is a search with nothing left in it, and "0 results" invites the reader to
// conclude the index is broken. Only the ones somebody would plausibly type on
// their own are listed; the full list is longer and saying so is not the point.
const SEARCH_STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "have",
  "he", "in", "is", "it", "its", "of", "on", "or", "she", "that", "the", "then",
  "there", "they", "this", "to", "was", "were", "will", "with", "what", "when",
  "who", "why", "how", "do", "does", "did", "don't", "not", "no", "but", "if",
]);

function searchEmptyHTML(query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const dropped = words.filter((w) => SEARCH_STOP_WORDS.has(w));
  if (words.length && dropped.length === words.length) {
    return `<div class="empty">Nothing to search for. Search ignores very common
      words${words.length === 1 ? "" : ", and every word here is one of them"} —
      ${dropped.map((w) => `<strong>${esc(w)}</strong>`).join(", ")} — because a
      word in nearly every page tells the index nothing. Try a word specific to
      what you are looking for.</div>`;
  }
  return `<div class="empty">No page contains <strong>${esc(query)}</strong>.
    ${words.length > 1
      ? "Every word has to appear for a page to rank first, so try fewer of them."
      : "Try a shorter word, or a different spelling — search matches whole words and their stems, not fragments."}
    </div>`;
}

// searchSeq orders the responses a live search produces. The nav token cannot
// do this job alone: every keystroke here belongs to the same navigation, so
// without a second counter a slow request for "wor" would overwrite the
// results already rendered for "worker".
let searchSeq = 0;
let searchAbort = null;

// showSearch renders the results view, either as an arrival (a hash change, a
// reload, a shared link) or as a live update from a keystroke. The difference
// is deliberate and total: an arrival is a navigation -- it resets scroll, takes
// focus, and shows a skeleton -- while a keystroke must do none of those things,
// because the caret is in the filter box and every one of them would yank it out
// or make the list strobe.
async function showSearch(query, live = false) {
  const title = query ? `Search: ${query}` : "Search";
  const view = live ? null : beginView(title, null);
  const myNav = nav;
  const main = $("main");
  const paint = (html) => {
    if (nav !== myNav) return false; // the user navigated away mid-flight
    if (view) return view.done(html);
    // Live search never renders a full-bleed layout, and it writes here
    // directly rather than through view.done(), so it clears the class itself.
    main.classList.remove("bleed");
    main.innerHTML = html;
    return true;
  };
  if (live) {
    setTitle(title);
  } else {
    // The rail's box holds the query too: the tree narrows to the same words,
    // and refining the search means typing in the field the query is already
    // in. beginView moved focus to the results, as it should for a navigation;
    // this view is the exception, because the next thing anyone does with a
    // result list is refine it.
    $("filter").value = query;
    if (treeFilter !== query) { treeFilter = query; renderTree(lastActiveSlug); }
    $("filter").focus({ preventScroll: true });
  }

  // Claim the view and drop any request still in flight BEFORE the empty-query
  // exit. Emptying the box is a result in its own right, and a search issued
  // for the text that was just deleted would otherwise land afterwards and
  // paint itself back over the cleared page.
  const my = ++searchSeq;
  searchAbort?.abort();
  searchAbort = null;
  if (!query) { paint(searchHTML("", [])); return; }
  searchAbort = new AbortController();
  // The pending class dims the outgoing results, but only after a quarter
  // second (the delay lives in the CSS transition). A local search answers in
  // single-digit milliseconds; flashing a loading state at that speed is worse
  // than showing none at all.
  if (live) main.querySelector(".hits")?.classList.add("pending");

  try {
    const hits = await api(searchURL(query), { signal: searchAbort.signal });
    if (my !== searchSeq) return; // a later keystroke owns the view now
    paint(searchHTML(query, hits));
  } catch (err) {
    if (err.handled || my !== searchSeq) return;
    paint(banner(err));
  }
}

const onSearchView = () => location.hash.startsWith("#/search/") || location.hash === "#/search";

// loadAllPages pages through the summaries endpoint until it runs dry. The
// server caps a single response; stopping at one page silently truncated the
// sidebar and -- worse -- made links to pages beyond the cap render as dead.
async function loadAllPages(id) {
  const limit = 1000;
  const all = [];
  for (let offset = 0; ; offset += limit) {
    const batch = await api(`/workspaces/${encodeURIComponent(id)}/pages?limit=${limit}&offset=${offset}`);
    all.push(...batch);
    if (batch.length < limit) return all;
  }
}

async function loadWorkspace(id) {
  state.workspace = id;
  localStorage.setItem(WORKSPACE_KEY, id);
  const meta = currentBench();
  if (meta) $("bench-label").textContent = benchLabel(meta);
  $("bench-name").title = meta ? `${meta.name} (${benchRef(meta)}) — ${meta.pageCount} pages` : "";
  for (const b of $("bench-list").querySelectorAll("button"))
    b.setAttribute("aria-current", String(b.dataset.id === id));
  $("bench").open = false;
  // A filter is about the bench that was open, not the one being opened.
  treeFilter = "";
  $("filter").value = "";
  // Until this bench's pages arrive the pill cannot tell "never built" from
  // "built outside the queue", so it waits rather than guessing.
  state.pagesLoaded = false;

  // The run feed comes first: every freshness dot in the tree is measured
  // against the refs it publishes, so loading it after the pages would paint
  // the whole rail grey and then repaint it.
  state.connectors = await api(`/workspaces/${encodeURIComponent(id)}/connectors`)
    .catch(() => []); // owner-gated; a 403 only costs the next-build sentence
  await refreshRunState();
  if (state.workspace !== id) return; // raced a bench switch
  state.pages = await loadAllPages(id);
  state.slugs = new Set(state.pages.map((p) => p.slug));
  state.pagesLoaded = true;
  renderRunPill();
  route();
  armRunPoll();

  // Arm the live poll for this workspace. Clearing first makes workspace
  // switches safe; the first tick captures the baseline revision.
  knownRevision = null;
  revToast?.dismiss?.();
  revToast = null;
  clearInterval(pollTimer);
  pollTimer = setInterval(pollTick, 30000);
  pollTick();
}

function route() {
  const hash = location.hash.replace(/^#\//, "");
  // A view ported to web/src registers under its first hash segment and wins
  // over the chain below; views is a Map, so "#/constructor" finds nothing.
  const head = hash.split("/", 1)[0];
  const ported = window.kiln?.views.get(head);
  if (ported) return showPorted(ported, hash);
  if (hash.startsWith("page/")) return showPage(decodeURIComponent(hash.slice(5)));
  if (hash.startsWith("search/")) return showSearch(decodeURIComponent(hash.slice(7)));
  if (hash === "overview") return overviewOrGetStarted();
  if (hash === "index") return showIndex();
  if (hash === "log") return showLog();
  if (hash === "graph") return showGraph();
  if (hash === "reviews") return showReviews(false);
  // reviews/all is the old hash for the same idea; keep it routable.
  if (hash === "reviews/history" || hash === "reviews/all") return showReviews(true);
  // Gaps was its own view in the rail. It is a queue in the inbox now, and
  // both hashes land on it -- bookmarks and habit outlive the reorganization.
  if (hash === "gaps" || hash === "reviews/gaps") return showReviews("gaps");
  // Sources and runs merged into one view; every hash it has ever had stays
  // routable so bookmarks and habit survive.
  if (hash === "ingest" || hash === "ingestion" || hash === "sources" || hash === "runs") return showSources();
  if (hash === "members") return showMembers();
  // "settings" is what people guess before they have seen the menu.
  if (hash === "bench" || hash === "settings") return showBench();
  if (hash === "mcp") return showMCP();
  if (hash === "steering") return showSteering();
  // The default landing, and the explicit one, both route through the same
  // check -- an empty hash is the common case on first load.
  return overviewOrGetStarted();
}

// showPorted mounts a Preact view into <main> through the window.kiln bridge.
// beginView does the navigation chores every view shares (token, title, nav
// state, focus, scroll, the departing view's cleanups); the unmount is itself
// a cleanup, so the next route() tears the component down before anything
// else renders. main is emptied and marked settled first: the delayed
// skeleton and done() both write innerHTML, which would wipe a mounted tree.
// Preact renders synchronously, so settleMain reads the mounted markup.
function showPorted(ported, hash) {
  beginView(ported.title, ported.view, ported.activeSlug(hash));
  const m = $("main");
  m.replaceChildren();
  m.removeAttribute("aria-busy");
  onViewCleanup(window.kiln.mount(m, ported.component, { hash, nav }));
  settleMain(m);
}

// A bench with no pages has no overview to show. Rather than an empty
// artifact, it gets the checklist that leads to one.
function overviewOrGetStarted() {
  return state.pages.length ? showOverview() : showGetStarted();
}

function setDrawer(open) {
  document.body.classList.toggle("nav-open", open);
  $("menu").setAttribute("aria-expanded", String(open));
  if (open) $("sidebar").querySelector("summary, input, a")?.focus();
  else $("menu").focus();
}

// ---- the command palette ----------------------------------------------------
// One box for both halves of finding something. The corpus is already in
// memory, so no keystroke costs a request; the last row hands the query off to
// full-text search, which is the one question the client cannot answer itself.
//
// The rail's filter box narrows the page tree. This answers "take me there".
const PALETTE_DESTINATIONS = [
  { title: "Overview", hash: "#/overview" }, { title: "Index", hash: "#/index" },
  { title: "Graph", hash: "#/graph" }, { title: "Gaps", hash: "#/gaps" },
  { title: "Log", hash: "#/log" }, { title: "Reviews", hash: "#/reviews" },
  { title: "Ingest", hash: "#/ingest" }, { title: "Steering", hash: "#/steering" },
  { title: "Members", hash: "#/members" }, { title: "Agent access (MCP)", hash: "#/mcp" },
  { title: "Bench configuration", hash: "#/bench" },
];

// ingestNow queues a build from wherever you are. The one palette entry that
// does something rather than going somewhere.
async function ingestNow() {
  try {
    const res = await api(`/workspaces/${encodeURIComponent(state.workspace)}/runs`,
      { method: "POST", body: {} });
    toast(res.created ? "Run queued" : "A run was already waiting — joined it");
    await refreshRunState();
    armRunPoll();
  } catch (err) {
    if (!err.handled) toast(err.message);
  }
}

let closePalette = null, palRows = [], palSelection = 0;

// paletteGroups returns [{label, items}]; items carry the flat order the
// keyboard walks, so a group header can never be landed on. A row marked
// `spends` starts paid work rather than navigating; renderPalette never
// pre-selects one, so Enter on a freshly opened or freshly typed palette
// cannot queue a build.
function paletteGroups(q) {
  const groups = [];
  const pageRow = (p, html) => ({
    html: html ?? esc(p.title || p.slug), hint: p.type, dot: `t-${p.type}`,
    hash: `#/page/${encodeURIComponent(p.slug)}`,
  });

  if (!q) {
    const bySlug = new Map(state.pages.map((p) => [p.slug, p]));
    const recent = lsGet(recentKey(), []).filter((s) => state.slugs.has(s))
      .map((s) => pageRow(bySlug.get(s)));
    if (recent.length) groups.push({ label: "Recent", items: recent });
    groups.push({ label: "Actions", items: [
      { html: "Ingest now", hint: "queue a build", dot: "t-action", act: ingestNow, spends: true },
      ...PALETTE_DESTINATIONS.map((v) =>
        ({ html: esc(v.title), hint: "go to", dot: "t-action", hash: v.hash })),
    ] });
    return groups;
  }

  // Six pages: past that the list stops being a shortlist and becomes a search
  // result, which is what the last row is for.
  // A row always shows the title, but the field that WON the match is often
  // the slug or a tag. Re-matching against the title is what puts the marks
  // where the reader is looking: highlighting only when the title happened to
  // be the best field meant they almost never appeared.
  const pages = matchPages(q).slice(0, 6).map((m) => {
    const title = m.p.title || m.p.slug;
    const inTitle = fuzzy(q, title);
    return pageRow(m.p, inTitle ? fuzzyHi(title, inTitle.idx) : esc(title));
  });
  if (pages.length) groups.push({ label: "Pages", items: pages });

  const actions = [];
  const ingest = fuzzy(q, "Ingest now");
  if (ingest) actions.push({ html: fuzzyHi("Ingest now", ingest.idx), hint: "queue a build",
    dot: "t-action", act: ingestNow, spends: true, score: ingest.score });
  for (const v of PALETTE_DESTINATIONS) {
    const m = fuzzy(q, v.title);
    if (m) actions.push({ html: fuzzyHi(v.title, m.idx), hint: "go to", dot: "t-action",
      hash: v.hash, score: m.score });
  }
  // On equal scores the row that goes somewhere outranks the one that spends:
  // "ingest" matches the Ingest view and "Ingest now" alike, and the build must
  // never be the one that wins the tie.
  actions.sort((a, b) => (b.score || 0) - (a.score || 0) || Boolean(a.spends) - Boolean(b.spends));
  actions.push({
    html: `Search full text for “${esc(q)}”`, hint: "every page", dot: "t-action",
    hash: `#/search/${encodeURIComponent(q)}`,
  });
  groups.push({ label: "Actions", items: actions });
  return groups;
}

function renderPalette(q) {
  const groups = paletteGroups(q.trim());
  palRows = groups.flatMap((g) => g.items);
  // The first row that is safe to fire. Spending rows stay in the list and
  // are reached by arrow keys or a click -- an explicit choice -- never by
  // simply pressing Enter.
  // -1 when every row spends: nothing is selected and Enter does nothing
  // until an arrow key picks a row.
  palSelection = palRows.findIndex((r) => !r.spends);
  let i = 0;
  const html = groups.map((g) => `<li class="pal-group" role="presentation">${esc(g.label)}</li>` +
    g.items.map((r) => {
      const idx = i++;
      return `<li id="pal-opt-${idx}" role="option" aria-selected="${idx === palSelection}"${
        idx === palSelection ? ' class="active"' : ""}>
        <span class="dot dot-6 ${r.dot}" aria-hidden="true"></span>
        <span class="pal-label">${r.html}</span>
        <span class="kind">${esc(r.hint)}</span></li>`;
    }).join("")).join("");
  $("palette-list").innerHTML = palRows.length ? html
    : `<li class="pal-empty" role="presentation">Nothing matched.</li>`;
  $("palette-input").setAttribute("aria-activedescendant",
    palSelection >= 0 ? `pal-opt-${palSelection}` : "");
}

function movePaletteSelection(delta) {
  if (!palRows.length) return;
  // From no selection, down lands on the first row and up on the last.
  const from = palSelection < 0 ? (delta > 0 ? -1 : 0) : palSelection;
  palSelection = (from + delta + palRows.length) % palRows.length;
  for (const li of $("palette-list").querySelectorAll("li[role=option]")) {
    const on = li.id === `pal-opt-${palSelection}`;
    li.classList.toggle("active", on);
    li.setAttribute("aria-selected", String(on));
    if (on) li.scrollIntoView({ block: "nearest" });
  }
  $("palette-input").setAttribute("aria-activedescendant", `pal-opt-${palSelection}`);
}

function pickPalette(i) {
  const row = palRows[i];
  if (!row) return;
  closePalette?.();
  if (row.act) { row.act(); return; }
  // Same-hash picks (e.g. re-opening the current page) never fire hashchange,
  // so route explicitly.
  if (location.hash === row.hash) route();
  else location.hash = row.hash;
}

// `seed` pre-fills the box. The graph's find is name-only, and the moment it
// comes up empty is the moment to hand the query to the search that reads what
// pages say -- carrying the words across rather than making someone retype them.
function openPalette(seed = "") {
  if (closePalette) return;
  $("palette-input").value = seed;
  renderPalette(seed);
  closePalette = openOverlay($("palette"), () => { closePalette = null; });
}

// ---- the rail's filter box --------------------------------------------------
// It narrows the page tree as you type -- "which pages are CALLED this" -- and
// Enter hands the query to full-text search, which answers what the pages
// actually SAY. The palette above covers the jump.
function onFilterInput() {
  const q = $("filter").value.trim();
  if (treeFilter !== q) {
    treeFilter = q;
    renderTree(lastActiveSlug);
  }
  if (!onSearchView()) return;
  // The results view keeps up with the box. replaceState rather than assigning
  // the hash: one history entry per keystroke would turn Back into a
  // spellcheck of everything typed on the way here.
  clearTimeout(filterTimer);
  filterTimer = setTimeout(() => {
    if ($("filter").value.trim() !== q) return;
    history.replaceState(null, "", `#/search/${encodeURIComponent(q)}`);
    showSearch(q, true);
  }, SEARCH_DEBOUNCE);
}

const SEARCH_DEBOUNCE = 160;
let filterTimer = null;

function wireFilterBox() {
  const input = $("filter");
  input.addEventListener("input", onFilterInput);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const q = input.value.trim();
      // Search is a route like any other view: Back returns to the results,
      // and the query survives a reload or a shared link.
      if (q) location.hash = "#/search/" + encodeURIComponent(q);
    } else if (e.key === "Escape") {
      // Stopped here so it never reaches the document handler and closes the
      // mobile drawer out from under someone clearing a filter.
      e.stopPropagation();
      if (input.value) { input.value = ""; onFilterInput(); }
    }
  });
}

// showAccount fills the account sheet with whoever is signed in. Three
// answers are possible and each is worth saying plainly: a named user, a
// deployment with authentication switched off, and a bearer token with no
// profile behind it.
// initialsOf takes at most two letters out of a name or login, which is all a
// 26px circle can hold. A name with no letters at all falls back to the glyph
// rather than to an empty circle.
function initialsOf(name) {
  const parts = String(name || "").split(/[\s._-]+/).filter(Boolean);
  const letters = parts.map((p) => p[0]).filter((c) => /[a-z0-9]/i.test(c));
  return (letters.slice(0, 2).join("") || "·").toUpperCase();
}

// PERSON_GLYPH stands in for initials when there is no name to take them from
// -- a token, or authentication switched off -- where a bare dot read as a
// loading indicator rather than as the account.
const PERSON_GLYPH = `<svg class="avatar-glyph" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM2.6 14.2c0-2.6 2.4-4.6 5.4-4.6s5.4 2 5.4 4.6z"/></svg>`;

async function showAccount() {
  const who = $("account-who");
  if (!who) return;
  // The button shows initials (or a person glyph) and, on desktop, a word:
  // the login when there is one, "Account" when there is not. Its accessible
  // name always contains that word, so what is seen is what can be said.
  const setAvatar = (label, name, shown = "Account") => {
    const a = $("avatar");
    if (!a) return;
    const dot = a.querySelector(".avatar-dot"), word = a.querySelector(".avatar-label");
    const initials = initialsOf(name);
    if (dot) {
      if (initials === "·") dot.innerHTML = PERSON_GLYPH;
      else dot.textContent = initials;
    }
    if (word) word.textContent = shown;
    a.setAttribute("aria-label", label);
    a.title = label;
  };
  try {
    const me = await api("/me");
    if (me?.anonymous) {
      who.textContent = "Signed in as nobody — this instance has authentication disabled";
      setAvatar("Account — authentication is disabled", "");
      return;
    }
    who.textContent = me?.login || me?.name || "Signed in";
    if (me?.name && me?.login) who.title = me.name;
    setAvatar(`Account — ${me?.login || me?.name || "signed in"}`, me?.name || me?.login,
      me?.login || me?.name || "Account");
  } catch (err) {
    if (err?.handled) return;
    // /me is absent on a deployment without browser sign-in. What that means
    // depends on how the caller got this far: with a token they are
    // authenticated and there is simply no profile behind it, and without one
    // the request would have been refused had authentication been on at all --
    // so reaching here unauthenticated means it is off. "Not signed in" would
    // read as a problem in a deployment where nothing is wrong.
    who.textContent = localStorage.getItem(TOKEN_KEY)
      ? "Signed in with a token"
      : "No account — this instance has authentication disabled";
    setAvatar(`Account — ${who.textContent}`, "");
  }
}

// slugify turns a typed name into the URL-safe slug the API accepts. The
// server validates independently; this only spares the user from having to
// know the rule.
const slugify = (name) => name.toLowerCase().trim()
  .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);

// wireBenchCreate binds a name field and a button to bench creation, used by
// both the first-run welcome and the "+ New bench" overlay.
function wireBenchCreate(nameID, buttonID, noteID, onDone) {
  const note = (msg) => {
    const n = $(noteID);
    if (n) { n.textContent = msg || ""; n.classList.toggle("error", Boolean(msg)); }
  };
  const submit = async () => {
    const name = $(nameID).value.trim();
    const slug = slugify(name);
    if (!slug) { note("give the bench a name"); return; }
    try {
      const created = await api("/workspaces", { method: "POST", body: { slug, name } });
      toast(`Created ${name}`);
      onDone?.();
      // Land *in* the bench that was just created, not back in whichever one
      // was open before: creating a bench is a statement of where you want
      // to be. The stored id is what boot() restores after the reload.
      localStorage.setItem(WORKSPACE_KEY, created.id);
      // Reload rather than patch state: a first bench changes the whole
      // shell, and a fresh boot is simpler than reconciling it in place.
      // It lands on Get started, which is the next thing to do.
      location.hash = "#/overview";
      location.reload();
    } catch (err) {
      if (!err.handled) note(err.message);
    }
  };
  once($(buttonID), submit);
  $(nameID).addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
  $(nameID).focus();
}

// openBenchCreator reuses the wizard overlay for a one-field form.
function openBenchCreator() {
  const body = $("wizard-body");
  let close = null;
  body.innerHTML = `
    <div class="wizard-head">
      <span class="wizard-steps">New bench</span>
      <button class="wizard-x" id="bench-x" aria-label="Close">&times;</button>
    </div>
    <p class="hint">A bench is one wiki and the sources it is compiled from.</p>
    <label class="hint" for="new-bench-name">Name</label>
    <input id="new-bench-name" placeholder="Team handbook" autocomplete="off">
    <div class="wizard-actions">
      <button class="btn" id="new-bench-create">Create bench</button>
    </div>
    <span class="hint" id="new-bench-note" role="status"></span>`;
  close = openOverlay($("wizard"), () => { body.innerHTML = ""; });
  $("bench-x").addEventListener("click", () => close?.());
  wireBenchCreate("new-bench-name", "new-bench-create", "new-bench-note", () => close?.());
}

async function boot() {
  $("menu").addEventListener("click", () =>
    setDrawer(!document.body.classList.contains("nav-open")));

  // Delegated so every view's "?" works without each one wiring its own, and
  // so a view that re-renders (the ingest poll) does not lose the binding.
  document.addEventListener("click", (e) => {
    const btn = e.target.closest?.("[data-help]");
    if (btn) openHelp(btn.dataset.help);

    // The footer menus are popups, so they close the way popups do: on a click
    // anywhere outside, and on choosing something inside. Opening one closes
    // the other -- two sheets over a narrow rail would overlap.
    const opened = e.target.closest?.(".footer-menu");
    for (const m of document.querySelectorAll(".footer-menu")) {
      if (!m.open) continue;
      if (m !== opened || e.target.closest(".footer-sheet a, .footer-sheet button")) {
        m.open = false;
      }
    }
  });
  // The bench picker and the avatar menu are popups over chrome, so they close
  // the way popups do: on a click outside, and on choosing something inside.
  document.addEventListener("click", (e) => {
    const bench = $("bench");
    if (bench?.open && !e.target.closest("#bench")) bench.open = false;
    // Anywhere outside the pill and the popover itself dismisses the popover.
    if (runPopOpen && !e.target.closest("#run-pop, #run-pill")) closeRunPop();
  });

  document.addEventListener("keydown", (e) => {
    // cmd/ctrl-K opens the palette from anywhere, INCLUDING while a text field
    // has focus: it is the way out of any box, not a shortcut that only works
    // when your hands are already off the keyboard.
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openPalette();
      return;
    }
    // Escape priority: palette (handled inside its own overlay) -> menus ->
    // run popover -> citation card -> hover preview -> drawer.
    if (e.key === "Escape") {
      const openMenu = document.querySelector(".footer-menu[open], #bench[open]");
      if (openMenu) { openMenu.open = false; openMenu.querySelector("summary")?.focus(); return; }
      if (closeRunPop()) { $("run-pill").focus(); return; }
      if (hideCite()) return;
      if (hidePreview()) return;
      if (document.body.classList.contains("nav-open")) setDrawer(false);
      return;
    }
    // Everything below is a bare letter, so it must never fire while someone
    // is typing one.
    const t = e.target;
    if (t?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t?.tagName ?? "")) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "/") { e.preventDefault(); $("filter")?.focus(); }
  });

  $("cmd-trigger").addEventListener("click", openPalette);
  $("run-pill").addEventListener("click", toggleRunPop);

  // Palette wiring: type to filter, arrows to move, Enter to go.
  $("palette-input").addEventListener("input", (e) => renderPalette(e.target.value));
  $("palette-input").addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); movePaletteSelection(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); movePaletteSelection(-1); }
    else if (e.key === "Enter") { e.preventDefault(); pickPalette(palSelection); }
  });
  // mousedown, not click: it wins the race against the input losing focus.
  $("palette-list").addEventListener("mousedown", (e) => {
    const li = e.target.closest("li[role=option]");
    if (!li) return;
    e.preventDefault();
    pickPalette([...$("palette-list").querySelectorAll("li[role=option]")].indexOf(li));
  });

  // Tapping the backdrop strip dismisses the drawer.
  document.addEventListener("click", (e) => {
    if (document.body.classList.contains("nav-open") &&
        !$("sidebar").contains(e.target) && e.target !== $("menu")) {
      setDrawer(false);
    }
  });

  // Wikilink previews: one delegated listener pair, pointer devices only.
  if (HOVERABLE.matches) {
    const target = (e) => e.target.closest?.("a.wikilink:not(.dead)");
    $("main").addEventListener("mouseover", (e) => { const a = target(e); if (a) showPreviewFor(a); });
    $("main").addEventListener("mouseout", (e) => { if (target(e)) hidePreview(); });
    $("main").addEventListener("focusin", (e) => { const a = target(e); if (a) showPreviewFor(a); });
    $("main").addEventListener("focusout", (e) => { if (target(e)) hidePreview(); });
  }
  // Navigation always dismisses a lingering preview card or pending timer.
  window.addEventListener("hashchange", hidePreview);

  // Citation markers: hover, focus and tap all open the card, on every device.
  // A pointer leaving a marker that also holds focus leaves the card up --
  // focus is still there, so the card stays until focus moves (WCAG 1.4.13).
  const citeBtn = (e) => e.target.closest?.(".cite-btn");
  $("main").addEventListener("mouseover", (e) => { const b = citeBtn(e); if (b) showCite(b); });
  $("main").addEventListener("mouseout", (e) => {
    const b = citeBtn(e);
    if (b && !b.contains(e.relatedTarget) && b !== document.activeElement) hideCiteSoon();
  });
  $("main").addEventListener("focusin", (e) => { const b = citeBtn(e); if (b) showCite(b); });
  $("main").addEventListener("focusout", (e) => { if (citeBtn(e)) hideCite(); });
  $("main").addEventListener("click", (e) => { const b = citeBtn(e); if (b) showCite(b); });
  // Pressing inside the card would otherwise move focus off its marker, and
  // the focusout would close the card under the pointer reading it.
  $("cite-card").addEventListener("mousedown", (e) => e.preventDefault());
  $("cite-card").addEventListener("mouseenter", () => clearTimeout(citeHideTimer));
  $("cite-card").addEventListener("mouseleave", () => { if (citeFor !== document.activeElement) hideCiteSoon(); });
  document.addEventListener("click", (e) => {
    if (!e.target.closest?.(".cite-btn, #cite-card")) hideCite();
  });
  window.addEventListener("hashchange", hideCite);
  // The pill's label is shorter on a phone; crossing the breakpoint redraws it.
  PHONE.addEventListener("change", renderRunPill);

  // Back-to-top after ~2 viewports; focus returns to main to keep tab order.
  const toTop = $("to-top");
  let scrollScheduled = false;
  window.addEventListener("scroll", () => {
    if (scrollScheduled) return;
    scrollScheduled = true;
    requestAnimationFrame(() => {
      scrollScheduled = false;
      toTop.hidden = scrollY < innerHeight * 2;
    });
  }, { passive: true });
  toTop.addEventListener("click", () => {
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
    $("main").focus({ preventScroll: true });
  });

  try {
    const { version, githubSignIn, sourcePollIntervalSeconds } = await api("/version");
    $("version").textContent = version;
    state.githubSignIn = Boolean(githubSignIn);
    state.sourcePollIntervalSeconds = Number(sourcePollIntervalSeconds) || 0;

    const workspaces = await api("/workspaces");
    if (!workspaces.length) {
      // Nothing is navigable without a bench: an empty picker, a page filter
      // over no pages, and ten views that would all render nothing. The
      // shell hides itself so the one thing worth doing is the only thing on
      // screen.
      document.body.classList.add("no-bench");
      // A dead end before this: a signed-in user with no bench was told to
      // run a CLI command on a machine they may not have.
      $("main").classList.remove("bleed");
      $("main").innerHTML = `<h1>Welcome</h1>
        <p class="hint">A bench is one wiki and the sources it is compiled from.
        Create one, then add a repository, web pages, or documents to it.</p>
        <label class="group-label" for="first-bench-name">Name</label>
        <input id="first-bench-name" placeholder="Team handbook" autocomplete="off">
        <button class="btn" id="first-bench-create">Create bench</button>
        <span class="hint" id="first-bench-note" role="status"></span>`;
      wireBenchCreate("first-bench-name", "first-bench-create", "first-bench-note");
      return;
    }
    state.benches = workspaces;
    $("bench-list").innerHTML = workspaces
      .map((w) => `<button type="button" data-id="${esc(w.id)}">${esc(benchLabel(w))} (${esc(w.pageCount)})</button>`)
      .join("") + `<button type="button" class="bench-new" id="bench-new">+ New bench</button>`;

    $("bench-list").addEventListener("click", (e) => {
      if (e.target.closest("#bench-new")) {
        $("bench").open = false;
        openBenchCreator();
        return;
      }
      const b = e.target.closest("button[data-id]");
      if (!b) return;
      if (b.dataset.id === state.workspace) { $("bench").open = false; return; }
      // A new workspace starts at its overview: carrying the previous page's
      // hash across would greet it with "page not found".
      location.hash = "#/overview";
      loadWorkspace(b.dataset.id);
    });
    window.addEventListener("hashchange", route);
    wireFilterBox();
    // Who the account sheet is about. Asked once at boot rather than on every
    // open: it does not change while the page is loaded, and a menu that waits
    // on a request to say your own name reads as broken.
    showAccount();

    if (localStorage.getItem(TOKEN_KEY) || csrfToken()) {
      const so = $("signout");
      // The group carries the separator above it, so an instance with nothing
      // to sign out of must hide the wrapper too -- a bare rule under the last
      // link is a divider between a list and nothing.
      $("signout-group").hidden = false;
      so.addEventListener("click", async () => {
        localStorage.removeItem(TOKEN_KEY);
        // A GitHub session is server-side: revoke it, not just the cookie.
        if (csrfToken()) {
          try {
            await fetch("/auth/logout", {
              method: "POST",
              headers: { "X-CSRF-Token": csrfToken(), "Content-Type": "application/json" },
            });
          } catch { /* the reload lands on the sign-in form either way */ }
        }
        location.reload();
      });
    }

    // The workspace choice survives a reload; see pickInitialBench for how a
    // stored id, a legacy slug and a vanished bench are each handled.
    await loadWorkspace(pickInitialBench(workspaces, localStorage.getItem(WORKSPACE_KEY)));
  } catch (err) {
    if (err.handled) return;
    $("main").classList.remove("bleed");
    $("main").innerHTML = banner(err, true);
    wireBannerRetry();
  }
}

boot();
