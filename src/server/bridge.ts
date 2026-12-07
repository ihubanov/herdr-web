/**
 * herdr-web bridge server.
 *
 * Security posture (deliberate — herdr's own binary opens NO network port):
 *   - binds 127.0.0.1 only, never 0.0.0.0
 *   - requires a shared token on every request and WS upgrade
 *   - token is generated per-run and printed once, or set HERDR_WEB_TOKEN
 *   - RPC proxying is allow-listed by method prefix, not open passthrough
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, existsSync, unlinkSync } from "node:fs";
import { connect as tcpConnect, type Socket as TcpSocket } from "node:net";
import { mkdir, writeFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname, extname, normalize } from "node:path";
import { call, rpc, isErr, subscribe, socketPath } from "./herdr-socket.ts";
// Terminal sessions are opened only by shared-terminal.ts, which owns their lifetime.
import { startFleetTracker, getFleet, onFleet, refresh as refreshFleet } from "./fleet.ts";
import { Identity, type User } from "./identity.ts";
import { say as enqueueSay, pending as pendingFor, onMessage, clearQueue, allPending, type AttrFmt } from "./send-queue.ts";
import { detect as detectStream, detectFromPane as detectStreamFromPane, open as openStream, type StreamHandle } from "./agent-stream.ts";
import { findTranscript, followTranscript, readBefore, TRANSCRIPT_ROOTS, type TranscriptHandle } from "./transcript.ts";
import * as InputLock from "./input-lock.ts";
import { slotStore, displayBusy, FIRST_SLOT, LAST_SLOT } from "./share-slots.ts";
import { loadViews, parseViewRequest, WINDOW_ACTIONS, type View } from "./views.ts";
import { paneTokens as makePaneTokens } from "./pane-tokens.ts";
import { gcRepo, processCwds } from "./worktree-gc.ts";
import { resumeCommand, SESSION_ID_RE } from "./resume.ts";
import * as SharedTerm from "./shared-terminal.ts";

// Loopback by default. HERDR_WEB_HOST widens the bind (e.g. 0.0.0.0 inside a container whose
// port is published to a LAN address that a tunnel fronts). The token stays mandatory either
// way — this changes reachability, not authentication. Never widen it on a machine whose port
// is directly routable from the internet.
const HOST = (process.env.HERDR_WEB_HOST || "127.0.0.1").trim();
const PORT = Number(process.env.HERDR_WEB_PORT || 7878);
const identity = new Identity();

/**
 * Optional pre-fill for the new-session dialog, e.g. "exec my-agent".
 *
 * herdr-web stays agent-agnostic: it hardcodes no agent and ships this empty.
 * A deployment that wants one-click sessions for a particular agent sets this
 * and the dialog pre-fills it — still visible and still editable, so the same
 * install keeps working for codex, cursor and plain shells.
 */
const DEFAULT_LAUNCH_CMD = (process.env.HERDR_WEB_DEFAULT_LAUNCH_CMD || "").trim();

/**
 * Launch-command policy. Default OFF keeps the agnostic behavior above (the
 * dialog shows an editable, prefilled command that works for codex/cursor/shell).
 * A single-agent deployment can set HERDR_WEB_LOCK_LAUNCH=1 to LOCK the field:
 * the new-session dialog then shows the base command read-only and offers only a
 * "--dangerously-skip-permissions" checkbox (default off) instead of free text.
 * This is a UI safety-rail, not a security boundary — a pane is a terminal, so a
 * user with a pane can type anything regardless; it just stops the new-session
 * dialog from being an arbitrary-command box.
 */
/**
 * Optional link to another front end for the same agent (e.g. the classic beast-server web
 * UI), rendered as a header button so a person who is not comfortable here can switch with
 * one click. Nothing is rendered when unset. Interfaces, not conversations: the other UI
 * shows its own sessions.
 */
const ALT_UI_URL = (process.env.HERDR_WEB_ALT_UI_URL || "").trim();
const ALT_UI_LABEL = (process.env.HERDR_WEB_ALT_UI_LABEL || "Classic UI").trim();

/**
 * Passthrough: URL prefixes owned by ANOTHER local server on this host, proxied verbatim — e.g.
 * the classic beast-server UI under /v1/ and /sage-ui/ so one public hostname can front both
 * front ends. These requests bypass this bridge's token check entirely (the upstream has its
 * own authentication) and are streamed as-is, so SSE works. Format:
 *   HERDR_WEB_PASSTHROUGH="/v1/=http://127.0.0.1:8787,/sage-ui/=http://127.0.0.1:8787"
 * Only http(s) upstreams, and THIS proxy does not upgrade WebSockets (the classic UI uses
 * SSE). That limit is local to passthrough: the shared-display proxy at /shared/<pane>/ has
 * its own upgrade path and does carry noVNC's socket — a reader asking "can noVNC work
 * through this at all" hits this comment first, and the answer there is yes.
 */
const PASSTHROUGH: Array<[string, string]> = (process.env.HERDR_WEB_PASSTHROUGH || "")
  .split(",").map((s) => s.trim()).filter(Boolean)
  .map((p): [string, string] => { const i = p.indexOf("="); return [p.slice(0, i).trim(), p.slice(i + 1).trim().replace(/\/$/, "")]; })
  .filter(([prefix, up]) => prefix.startsWith("/") && /^https?:\/\//.test(up));

async function passthrough(req: Request): Promise<Response | null> {
  if (PASSTHROUGH.length === 0) return null;
  const url = new URL(req.url);
  const hit = PASSTHROUGH.find(([prefix]) => url.pathname === prefix.replace(/\/$/, "") || url.pathname.startsWith(prefix));
  if (!hit) return null;
  const headers = new Headers(req.headers);
  for (const h of ["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "te", "trailer", "accept-encoding"]) headers.delete(h);
  headers.set("x-forwarded-host", url.host);
  headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
  const init: RequestInit & { duplex?: "half" } = { method: req.method, headers, redirect: "manual" };
  if (req.method !== "GET" && req.method !== "HEAD") { init.body = req.body; init.duplex = "half"; }
  let up: Response;
  try { up = await fetch(hit[1] + url.pathname + url.search, init as RequestInit); }
  catch (e) { return new Response(`upstream ${hit[1]} unreachable: ${String(e).slice(0, 120)}`, { status: 502 }); }
  const rh = new Headers(up.headers);
  // fetch() already decoded any content-encoding; the length no longer matches either.
  for (const h of ["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length"]) rh.delete(h);
  return new Response(up.body, { status: up.status, statusText: up.statusText, headers: rh });
}

/** Where an UNauthenticated visit to "/" goes instead of a bare 401 — e.g. the classic UI's path when
 *  this bridge has taken over a hostname whose old bookmarks people still hold. Unset = 401 as before. */
const UNAUTH_REDIRECT = (process.env.HERDR_WEB_UNAUTH_REDIRECT || "").trim();

/** Serve a small sign-in page at "/" to an unauthenticated visitor (paste your access link or token)
 *  instead of a bare 401. Takes precedence over HERDR_WEB_UNAUTH_REDIRECT. The page only turns the
 *  pasted token into the normal ?token= URL — there is no new credential path. */
const LOGIN_PAGE = ["1", "true", "yes", "on"].includes((process.env.HERDR_WEB_LOGIN_PAGE || "").trim().toLowerCase());
function loginPage(err = false): Response {
  const alt = ALT_UI_URL ? `<p class="alt"><a href="${ALT_UI_URL.replace(/"/g, "&quot;")}" rel="noopener">Use the ${ALT_UI_LABEL.replace(/</g, "&lt;")} instead</a></p>` : "";
  const name = (AGENT_NAME || "herdr").replace(/</g, "&lt;");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${name} — sign in</title>
<style>:root{color-scheme:dark light}body{font:15px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1115;color:#e6e6e6}
form{background:#171a21;border:1px solid #2a2f3a;border-radius:12px;padding:28px 28px 20px;width:min(420px,92vw)}h1{font-size:20px;margin:0 0 6px}p{margin:6px 0 14px;color:#a9b0bd}
input{width:100%;box-sizing:border-box;font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #3a4150;background:#0f1115;color:inherit}button{margin-top:12px;width:100%;font:inherit;padding:10px;border-radius:8px;border:0;background:#4f7cff;color:#fff;cursor:pointer}
.alt{margin:16px 0 0;text-align:center}.alt a{color:#a9b0bd}.err{color:#ff8a8a;min-height:1.4em;margin:8px 0 0}</style></head><body>
<form method="post" action="/login"><h1>${name}</h1><p>Paste your personal access link, or just the token from it. It is kept in a protected cookie — never in the address bar.</p>
<input id="t" name="token" autocomplete="off" autofocus placeholder="https://…/?token=… or the token" aria-label="access link or token"><button type="submit">Sign in</button><div class="err" id="e">${err ? "That link or token was not accepted." : ""}</div>${alt}</form></body></html>`;
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

/**
 * Resume picker: let the "+" dialog open an EXISTING agent conversation as a pane. Off by default
 * (HERDR_WEB_RESUME=1) because it only works when the agent's launcher honours the contract:
 * the picker prepends `HERDR_UI_RESUME=<session_id>` to the locked launch command and nothing
 * else. The list comes from the classic server's own session API on loopback, called with a
 * server-held token that never reaches the browser; titles are the first human line of each
 * transcript under $CLAUDE_CONFIG_DIR/projects.
 */
const RESUME_ENABLED = ["1", "true", "yes", "on"].includes((process.env.HERDR_WEB_RESUME || "").trim().toLowerCase());
const SESSIONS_URL = (process.env.HERDR_WEB_SESSIONS_URL || "http://127.0.0.1:8787/v1/beast/sessions").trim();
const SESSIONS_TOKEN = (process.env.HERDR_WEB_SESSIONS_TOKEN || process.env.BEAST_SERVER_TOKEN || "").trim();
// One definition, in transcript.ts. This used to be a second, differently
// derived copy, which is how a pane could find a conversation's title here and
// never its history there.
const titleCache = new Map<string, { at: number; title: string | null }>();
function sessionTitle(id: string): string | null {
  const c = titleCache.get(id); if (c && Date.now() - c.at < 60_000) return c.title;
  let title: string | null = null;
  try {
    const fs = require("fs") as typeof import("fs");
    for (const [root, dir] of TRANSCRIPT_ROOTS.flatMap((r) => {
      try { return fs.readdirSync(r).map((d) => [r, d] as const); } catch { return []; }
    })) {
      const p = join(root, dir, `${id}.jsonl`);
      let fd: number; try { fd = fs.openSync(p, "r"); } catch { continue; }
      const buf = Buffer.alloc(256 * 1024); const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
      for (const line of buf.subarray(0, n).toString("utf8").split("\n")) {
        try {
          const o = JSON.parse(line); const m = o?.message ?? o;
          if (m?.role !== "user") continue;
          const cnt = m.content; const t = typeof cnt === "string" ? cnt : Array.isArray(cnt) ? cnt.filter((x: any) => x?.type === "text").map((x: any) => x.text).join(" ") : "";
          const line1 = (t || "").replace(/\s+/g, " ").trim();
          if (line1 && !line1.startsWith("[") && !line1.startsWith("<")) { title = line1.slice(0, 90); break; }
        } catch { /* not json */ }
      }
      break;
    }
  } catch { /* no transcripts here */ }
  titleCache.set(id, { at: Date.now(), title });
  return title;
}
/**
 * Which conversations a pane holds RIGHT NOW (session id -> pane id): two writers corrupt one
 * transcript, so the picker marks these and resume refuses them. pane.list carries no tokens,
 * hence one pane.get per pane — a handful, and only on a picker open or a resume.
 */
async function openSessions(): Promise<Map<string, string>> {
  const openIn = new Map<string, string>();
  try {
    const pl: any = await call("pane.list");
    for (const p of pl?.panes ?? []) {
      try {
        const sid = sessionIdFor((await call("pane.get", { pane_id: p.pane_id }))?.pane);
        if (sid) openIn.set(sid, p.pane_id);
      } catch { /* pane vanished mid-scan */ }
    }
  } catch { /* herdr unreachable: no marks rather than no answer */ }
  return openIn;
}

async function listSessions(): Promise<Array<{ id: string; title: string | null; messages: number; created_at: number; last_activity_at: number; busy: boolean }>> {
  const r = await fetch(SESSIONS_URL, { headers: SESSIONS_TOKEN ? { authorization: `Bearer ${SESSIONS_TOKEN}` } : {} });
  if (!r.ok) throw new Error(`session list ${r.status}`);
  const d: any = await r.json();
  const raw: any[] = Array.isArray(d) ? d : Array.isArray(d?.sessions) ? d.sessions : Object.values(d ?? {});
  return raw.filter((x) => x && typeof x.session_id === "string").map((x) => ({
    id: x.session_id, title: (typeof x.title === "string" && x.title.trim()) || sessionTitle(x.session_id), messages: Number(x.message_count ?? 0),
    created_at: Number(x.created_at ?? 0), last_activity_at: Number(x.last_activity_at ?? 0), busy: !!x.busy,
  })).sort((a, b) => b.last_activity_at - a.last_activity_at).slice(0, 50);
}

/**
 * Cookie sessions (default ON; HERDR_WEB_COOKIE_AUTH=0 restores query-only auth). The token in
 * the URL is the credential, and a URL is on screen, in history and in bookmarks — a photo of the
 * screen is a login. So: POST /login (the sign-in page) or any page visit that arrives WITH
 * ?token= for a NAMED user sets an HttpOnly cookie carrying the token and redirects to the same
 * path without it. Every later request authenticates from the cookie; the address bar stays
 * clean. Ephemeral (expose.sh) tokens keep the query form, because their claim-on-first-use
 * pin depends on it. GET /logout clears the cookie.
 */
const COOKIE_AUTH = !["0", "false", "off", "no"].includes((process.env.HERDR_WEB_COOKIE_AUTH || "1").trim().toLowerCase());
const AUTH_COOKIE = "hw_auth";
// SameSite=Lax: a top-level cross-origin GET still carries the cookie. That is safe only while every
// state-changing endpoint is a POST — keep it that way (or move to Strict and accept that a link from
// elsewhere lands signed-out).
const AUTH_COOKIE_MAX_AGE = 30 * 24 * 3600;
function cookieToken(req: Request): string | null {
  if (!COOKIE_AUTH) return null;
  const c = req.headers.get("cookie") ?? "";
  for (const part of c.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === AUTH_COOKIE) { try { return decodeURIComponent(v.join("=")); } catch { return v.join("="); } }
  }
  return null;
}
function cookieable(token: string): boolean {
  // named users and the admin: yes. ephemeral (pinned) guests: no — see above.
  return !!identity.resolve(token) && identity.pinState(token) === null;
}
function setAuthCookie(req: Request, token: string): string {
  return `${AUTH_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${AUTH_COOKIE_MAX_AGE};${secureAttr(req)}`;
}
function clearAuthCookie(req: Request): string {
  return `${AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0;${secureAttr(req)}`;
}
function tokenFromPasted(v: string): string {
  const s = (v || "").trim();
  if (/^https?:\/\//i.test(s)) { try { return new URL(s).searchParams.get("token") || ""; } catch { return ""; } }
  return s;
}

/** Which view a pane opens in before the person has chosen: "chat" (default) or "terminal". */
const DEFAULT_VIEW = (process.env.HERDR_WEB_DEFAULT_VIEW || "chat").trim() === "terminal" ? "terminal" : "chat";

const LOCK_LAUNCH = ["1", "true", "yes", "on"].includes(
  (process.env.HERDR_WEB_LOCK_LAUNCH || "").trim().toLowerCase(),
);

/**
 * Brandable name for the agent people are talking to, e.g. "Alice".
 *
 * In a shared session the transcript reads "alice: …" / "bob: …" with the
 * replies unattributed, which is odd when several humans are talking to one
 * agent. Naming it makes the conversation legible. Empty means unbranded.
 */
const AGENT_NAME = (process.env.HERDR_WEB_AGENT_NAME || "").trim();

/**
 * Embedded iframe views, advertised by an agent as an `iframe_url` pane token.
 *
 * OFF BY DEFAULT, deliberately. An iframe puts agent-controlled content inside
 * the page that holds the viewer's herdr-web token, so a prompt-injected agent
 * could render a convincing fake prompt inside a UI the user trusts. This is a
 * switch on an attack surface, not a preference.
 *
 *   off       tokens ignored entirely (default)
 *   loopback  only 127.0.0.1 / localhost — covers the noVNC case, which is the
 *             one where the agent and the user genuinely share a surface
 *   on        any http(s) origin
 */
type IframePolicy = "off" | "loopback" | "on";
/**
 * How the author reaches an agent that is fed keystrokes.
 *
 *   auto   (default) the structured envelope when the pane asks for it by
 *          advertising attr_fmt=json1, the legacy prefix otherwise
 *   json   always the envelope — only sane if every agent here understands it
 *   prefix always "name: message", the old behaviour
 *   none   never attribute
 */
const ATTRIBUTION = (process.env.HERDR_WEB_ATTRIBUTION || "auto").toLowerCase();

/**
 * Ask the pane how it wants attribution. Same discovery route as stream_sock
 * and iframe_url: a metadata token the agent sets, so an agent opts IN to the
 * envelope and nothing else is disturbed by its arrival.
 */
async function attrFmtFor(paneId: string): Promise<AttrFmt> {
  if (ATTRIBUTION === "json") return "json1";
  if (ATTRIBUTION === "prefix") return "prefix";
  if (ATTRIBUTION === "none") return "none";
  try {
    const tokens = (await call("pane.get", { pane_id: paneId }))?.pane?.tokens ?? {};
    const want = String(tokens.attr_fmt ?? "").trim().toLowerCase();
    if (want === "json1" || want === "json") return "json1";
    if (want === "none") return "none";
  } catch { /* pane vanished; fall through */ }
  return "prefix";
}

/**
 * The format for TYPED keystrokes, which is deliberately stricter than
 * attrFmtFor. The two answer different questions and the difference is the
 * whole bug this exists to fix.
 *
 * attrFmtFor asks "how should attribution travel in a message this bridge
 * submits for the user?" — and for a pane that says nothing the answer is the
 * legacy in-line prefix, because a submitted message has to name its author
 * somewhere or the agent cannot tell you from itself.
 *
 * A keystroke is not a submitted message. The user is typing in the pane
 * directly, so a prefix there is not attribution, it is an edit to their line:
 * "bart: /mcp" is not a command. So typed input prefixes ONLY when the pane
 * explicitly asks for prefix, and a silent pane gets nothing.
 *
 * A plain `claude` pane advertises no attr_fmt at all, which is exactly the
 * case that was broken: attrFmtFor's fallthrough resolved such a pane to
 * "prefix", overwriting the attach-time "assume none" with its own answer a
 * moment later — the fix held for the first keystroke and no more. An agent
 * that wants the envelope (claude-local does, at herdr registration) advertises
 * json1 and is unaffected either way, because keystrokes cannot form one.
 */
async function typedAttrFmtFor(paneId: string): Promise<AttrFmt> {
  if (ATTRIBUTION === "json") return "json1";
  if (ATTRIBUTION === "prefix") return "prefix";
  if (ATTRIBUTION === "none") return "none";
  try {
    const tokens = (await call("pane.get", { pane_id: paneId }))?.pane?.tokens ?? {};
    const want = String(tokens.attr_fmt ?? "").trim().toLowerCase();
    return want === "prefix" ? "prefix" : "none";
  } catch { /* pane vanished; the safe answer is no prefix */ }
  return "none";
}

const UPLOAD_DIR = process.env.HERDR_WEB_UPLOAD_DIR
  || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "herdr-web", "uploads");
const UPLOAD_MAX = Number(process.env.HERDR_WEB_UPLOAD_MAX_BYTES || 25 * 1024 * 1024);
/**
 * The "brain" display: the SAGE dashboard, in a browser of its own. It is NOT a pane's shared
 * browser — its own X display, profile and ports, never advertised on a pane, no CDP gate
 * (nothing drives it but the viewer) — and the browser is locked to the dashboard: kiosk mode,
 * and every request except the dashboard's origin goes to a dead proxy (shared-browser.sh
 * --lock-to). The browser runs on THIS host, so loopback is the SAGE node on this host.
 */
const BRAIN_URL = process.env.HERDR_WEB_BRAIN_URL || "http://127.0.0.1:8099/ui/";
const BRAIN_ID = "~brain";                        // a path key no herdr pane id can take
const BRAIN_N = 49;                               // below the pane range (50..89)
const BRAIN_WS = 6900 + BRAIN_N;

/** This bridge as seen from a process on the same host: what a pane-side program dials. */
const LOCAL_URL = (() => {
  const h = !HOST || HOST === "0.0.0.0" || HOST === "::" ? "127.0.0.1" : HOST;
  return `http://${h.includes(":") ? `[${h}]` : h}:${PORT}`;
})();

/**
 * Each pane's own token, for its shared browser and input lock only (see
 * pane-tokens.ts). Kept in step with the fleet: minted as panes appear,
 * revoked as they go.
 */
const paneTokens = makePaneTokens(LOCAL_URL);
onFleet((fleet) => paneTokens.sync(fleet.map((f) => f.pane_id)));

/** The routes a pane token opens. Everything else needs a real user. */
const PANE_SCOPED = new Set(["/api/share", "/api/input-lock", "/api/input-lock/watch"]);

/** The pane a request is scoped to when it came in on a pane token rather than a user's. */
function paneScope(req: Request): string | null {
  return whoami(req) ? null : paneTokens.resolve(tokenOf(req));
}

/**
 * The pane's shared browser if it is up: it holds a slot, Chrome's CDP answers,
 * the gate answers (any HTTP reply, a 423 included), and the view is advertised.
 * Looks only; never takes a slot or starts anything.
 */
async function runningBrowser(paneId: string): Promise<{ n: number; url: string } | null> {
  const n = shareSlots.peek(paneId);
  if (n === null) return null;
  const probe = (port: number) => fetch(`http://127.0.0.1:${port}/json/version`,
    { signal: AbortSignal.timeout(1500) }).then((r) => r).catch(() => null);
  const [chrome, gate] = await Promise.all([probe(9300 + n), probe(9400 + n)]);
  if (!chrome?.ok || !gate) return null;
  const view = await iframeForPane(paneId);
  return view.url ? { n, url: view.url } : null;
}

/**
 * Whether the user holding input shuts the agent out of the shared browser.
 * co-drive (default): no, the lock is shown but does not block, so an agent can
 * keep working beside the user. exclusive: the CDP gate refuses the agent
 * unless it holds the lock. See tools/cdp-gate.ts. A gate keeps the mode it was
 * started with, so a change applies to browsers started after it.
 */
const CDP_MODE = (process.env.HERDR_WEB_CDP_MODE || "").trim().toLowerCase() === "exclusive" ? "exclusive" : "co-drive";
/**
 * Open a view for whoever is watching the pane the moment an agent offers it,
 * instead of waiting for a click on "view". HERDR_WEB_AUTO_OPEN=0 turns it off.
 */
const AUTO_OPEN = !/^(0|off|false|no)$/i.test((process.env.HERDR_WEB_AUTO_OPEN ?? "").trim());

/**
 * In co-drive mode the user's input never blocks the agent, so holding the
 * lock is ceremony: the viewer just has input, and the take/release buttons
 * go. HERDR_WEB_AUTO_INPUT=0 brings them back. Exclusive mode always keeps them.
 */
const AUTO_INPUT = CDP_MODE === "co-drive"
  && !/^(0|off|false|no)$/i.test((process.env.HERDR_WEB_AUTO_INPUT ?? "").trim());

/** The pane's view_request token, parsed (see parseViewRequest in views.ts). */
function viewRequestOf(tokens: Record<string, string>) {
  return parseViewRequest(String(tokens.view_request ?? ""), VIEWS.views.map((v) => v.id));
}
const VIEW_REQUEST_TTL_MS = 60_000;

/** Extra views beside "View" (see views.ts). Read once at start; none when unset. */
const VIEWS = loadViews(process.env.HERDR_WEB_VIEWS);
for (const e of VIEWS.errors) console.error(`[views] ${e}`);
if (VIEWS.views.length) console.log(`[views] ${VIEWS.views.map((v) => v.id).join(", ")}`);
/** Where noVNC's modules are, for the viewer a vnc view is shown in. */
const NOVNC_ROOT = (process.env.NOVNC_ROOT || "/usr/share/novnc").replace(/\/$/, "");
const SHIM_PAGE = new URL("../../tools/novnc-shim/index.html", import.meta.url).pathname;

/** Whether a view answers. A url view is not probed: the browser loads it, not us. */
async function viewStatus(v: View) {
  if (v.kind !== "vnc") return { id: v.id, kind: v.kind, reachable: true };
  const reachable = await new Promise<boolean>((done) => {
    const s = tcpConnect(v.port, v.host);
    const end = (ok: boolean) => { s.destroy(); done(ok); };
    s.setTimeout(1500, () => end(false));
    s.on("connect", () => end(true));
    s.on("error", () => end(false));
  });
  return { id: v.id, kind: v.kind, reachable, iframe_url: `/views/${encodeURIComponent(v.id)}/?input=free&resize=${v.resize}` };
}

/** Each pane's shared-browser display, handed out rather than hashed (see share-slots.ts). */
const shareSlots = slotStore(undefined, (n) => VIEWS.reserved.has(n) || displayBusy(n));
/** The display the old hashed numbering gave a pane: only a hint for adopting one it started. */
function legacySlot(paneId: string): number {
  return FIRST_SLOT + (Math.abs([...paneId].reduce((h, c) => h * 31 + c.charCodeAt(0), 7)) % 40);
}

/**
 * A slot outlives its pane unless something gives it back, and there are only
 * 40: a pane closed with its browser up would hold one forever. So a pane that
 * has been gone from the fleet for two sweeps in a row has its browser stopped
 * and its slot released. Two sweeps, not one, so a fleet refresh that briefly
 * misses a pane (herdr restarting) does not tear down a live display; and never
 * on an empty fleet, which is what a failed refresh looks like.
 */
const slotGone = new Set<string>();
setInterval(() => {
  const fleet = getFleet();
  if (!fleet.length) return;
  const live = new Set(fleet.map((f) => f.pane_id));
  for (const paneId of shareSlots.panes()) {
    if (live.has(paneId)) { slotGone.delete(paneId); continue; }
    if (!slotGone.has(paneId)) { slotGone.add(paneId); continue; }
    slotGone.delete(paneId);
    const n = shareSlots.peek(paneId);
    shareSlots.release(paneId);
    InputLock.forget(paneId);
    if (n === null) continue;
    try {
      const script = join(dirname(new URL(import.meta.url).pathname), "..", "..", "tools", "shared-browser.sh");
      Bun.spawn([script, "--stop", "--display", String(n), "--port", String(6900 + n)],
                { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      console.log(`[share] pane ${paneId} is gone; stopped its display :${n} and freed the slot`);
    } catch { /* the slot is free either way */ }
  }
}, 60_000);
/**
 * Worktree GC (see worktree-gc.ts for the safety contract). herdr never removes
 * a pane's worktree, so this sweeps the repos the fleet's panes are in and
 * removes worktrees whose work is already in main. dry-run (the default) only
 * logs what it would remove; "on" removes; "off" does not run.
 *
 * A repo is learned from a live pane's cwd and remembered, so a worktree is
 * still found after the pane that made it has closed.
 */
const GC_MODE = (() => {
  const v = (process.env.HERDR_WEB_WORKTREE_GC || "dry-run").trim().toLowerCase();
  return v === "on" || v === "off" ? v : "dry-run";
})();
const GC_EVERY_MS = Math.max(1, Number(process.env.HERDR_WEB_WORKTREE_GC_HOURS) || 6) * 3600_000;
const GC_MIN_IDLE_MS = Math.max(1, Number(process.env.HERDR_WEB_WORKTREE_GC_MIN_IDLE_HOURS) || 24) * 3600_000;
const gcRepos = new Set<string>();
let gcRunning = false;
async function worktreeSweep() {
  const fleet = getFleet();
  if (gcRunning || !fleet.length) return;
  gcRunning = true;
  try {
    const paneCwds = [...new Set(fleet.map((f) => f.cwd).filter(Boolean))];
    for (const cwd of paneCwds) {
      try {
        const src = (await call("worktree.list", { cwd }))?.source?.source_checkout_path;
        if (typeof src === "string" && src) gcRepos.add(src);
      } catch { /* not a repo, or herdr busy: next sweep */ }
    }
    // Without /proc nothing says which worktrees are in use, so nothing is judged idle.
    const procs = processCwds();
    if (procs === null) { console.log("[worktree-gc] cannot read /proc; skipping"); return; }
    const live = [...procs, ...paneCwds];
    for (const repo of gcRepos) {
      if (!existsSync(repo)) { gcRepos.delete(repo); continue; }
      const acts = await gcRepo(repo, {
        dryRun: GC_MODE !== "on", live, uid: process.getuid?.() ?? null, minIdleMs: GC_MIN_IDLE_MS,
      });
      for (const a of acts) {
        if (a.action !== "kept") console.log(`[worktree-gc] ${a.action} ${a.path} (${a.branch}): ${a.reason}`);
      }
    }
  } finally { gcRunning = false; }
}
if (GC_MODE !== "off") {
  setTimeout(() => void worktreeSweep(), 5 * 60_000);
  setInterval(() => void worktreeSweep(), GC_EVERY_MS);
}

let brainView: string | null = null;              // the iframe path of the running display
/**
 * The brain browser is not cheap: the graph is WebGL drawn in software (no GPU), measured at
 * 4.5-6.6 cores on jack — and it burns that whether or not anyone is looking. So it runs only
 * while watched: when the last viewer's socket closes (or nobody connects after a start), it is
 * stopped after BRAIN_IDLE_MS, and the brain button starts it again. Freezing the page instead
 * was tried: it stops the cost, but a frozen page never resumes rendering in place.
 * HERDR_WEB_BRAIN_IDLE_SECONDS=0 keeps it running.
 */
const BRAIN_IDLE_MS = Math.max(0, Number(process.env.HERDR_WEB_BRAIN_IDLE_SECONDS ?? 60)) * 1000;
let brainViewers = 0;
let brainIdleTimer: ReturnType<typeof setTimeout> | null = null;
let brainStopping: Promise<unknown> | null = null;
function brainScript(): string {
  return join(dirname(new URL(import.meta.url).pathname), "..", "..", "tools", "shared-browser.sh");
}
function armBrainIdle(): void {
  if (brainIdleTimer) { clearTimeout(brainIdleTimer); brainIdleTimer = null; }
  if (!BRAIN_IDLE_MS || brainViewers > 0 || brainView === null) return;
  brainIdleTimer = setTimeout(() => {
    brainIdleTimer = null;
    if (brainViewers > 0 || brainView === null) return;
    brainView = null;
    const { HERDR_PANE_ID: _drop, ...env } = process.env;
    const proc = Bun.spawn([brainScript(), "--stop", "--display", String(BRAIN_N), "--port", String(BRAIN_WS)],
      { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    console.log("[brain] no viewers, display stopped");
    brainStopping = proc.exited.finally(() => { brainStopping = null; });
  }, BRAIN_IDLE_MS);
}
const IFRAME_POLICY: IframePolicy = (() => {
  const v = (process.env.HERDR_WEB_IFRAMES || "off").trim().toLowerCase();
  return v === "on" || v === "loopback" ? v : "off";
})();

/**
 * An iframe is only safe to grant `allow-same-origin` when its origin differs
 * from ours — otherwise the frame can reach into this page and read the token.
 * Rejecting our own origin is what makes that sandbox choice defensible.
 */
export /**
 * `Secure` when the viewer actually arrived over TLS.
 *
 * Not unconditional: herdr-web binds loopback and is commonly reached over
 * plain http, where a Secure cookie is simply dropped and the session silently
 * fails to stick. Behind a TLS reverse proxy the connection to us is still
 * http, so the proxy's x-forwarded-proto is the only thing that knows.
 */
function secureAttr(req: Request): string {
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const https = proto ? proto === "https" : new URL(req.url).protocol === "https:";
  return https ? " Secure;" : "";
}

function iframeUrlAllowed(raw: string, policy: IframePolicy, selfPort: number):
    { ok: true; url: string } | { ok: false; reason: string } {
  if (policy === "off") return { ok: false, reason: "iframes disabled (HERDR_WEB_IFRAMES=off)" };
  let u: URL;
  try { u = new URL(raw); } catch { return { ok: false, reason: "not a valid URL" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, reason: `scheme ${u.protocol} not allowed` };
  }
  const host = u.hostname;
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (policy === "loopback" && !isLoopback) {
    return { ok: false, reason: "only loopback URLs allowed (HERDR_WEB_IFRAMES=loopback)" };
  }
  // Never frame ourselves: same origin would let the frame drop its sandbox and
  // read this page, token included.
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  if (isLoopback && Number(port) === selfPort) {
    return { ok: false, reason: "refusing to frame herdr-web's own origin" };
  }
  return { ok: true, url: u.toString() };
}
const TOKEN = identity.adminToken;
const WEB_ROOT = new URL("../web/", import.meta.url).pathname;

/** Methods the browser may invoke. Mutating server lifecycle is excluded. */
const ALLOWED_PREFIXES = [
  "ping",
  "workspace.",
  "tab.",
  "pane.",
  "agent.",
  "layout.",
  "worktree.",
  "session.snapshot",
  "notification.show",
];
/** Never reachable from the browser, admin or not. */
const DENIED = new Set(["server.stop", "server.live_handoff"]);

/**
 * Destructive structure changes. Creation is open to everyone. Closing a
 * session is open to every signed-in user — people clean up their own chats —
 * but not to tunnel guests. Wider destruction (a whole space, a worktree on
 * disk) stays admin-only, because it takes other people's sessions with it.
 */
const ADMIN_ONLY = new Set(["workspace.close", "worktree.remove"]);
const NO_GUESTS = new Set(["pane.close", "tab.close"]);

// Start the resident fleet tracker before serving.
const stopFleet = startFleetTracker();
process.on("SIGINT", () => { stopFleet(); process.exit(0); });
process.on("SIGTERM", () => { stopFleet(); process.exit(0); });

function methodAllowed(m: string): boolean {
  if (DENIED.has(m)) return false;
  return ALLOWED_PREFIXES.some((p) => (p.endsWith(".") ? m.startsWith(p) : m === p));
}

/** Resolve the caller to a user, or null to reject. */
function whoami(req: Request): User | null {
  const url = new URL(req.url);
  const t = url.searchParams.get("token") || req.headers.get("x-herdr-token") || cookieToken(req);
  return identity.resolve(t);
}
function authed(req: Request): boolean {
  return whoami(req) !== null;
}

/**
 * The URL a BROWSER should point at for a pane's advertised view, built from
 * tokens already in hand. Never throws.
 *
 * A raw 127.0.0.1 URL is right on this host and useless to everyone else. The
 * pane token still holds the real http://127.0.0.1:<port>/... URL, because that
 * is what is true ON THIS HOST; what must never reach a remote viewer is that
 * URL itself — their browser would resolve 127.0.0.1 to their own machine and
 * show nothing, which is exactly what happened behind the tunnel. So the token
 * stays the single source of truth and the bridge proxies it, rewriting a
 * display we can proxy onto our own origin. Both /api/capability and /api/share
 * answer with this, because a button and a tool call handing back different URLs
 * for the same display is a bug waiting to happen.
 *
 * Only loopback targets are ever proxied: this turns herdr-web into an open
 * relay otherwise, reachable by anyone who can name a pane.
 *
 * Takes tokens rather than an id for the same reason as detectFromPane: the
 * /api/capability handler resolves the pane once and passes them down. A caller
 * holding only an id wants iframeForPane, which fetches them first.
 */
async function iframeFromTokens(
  paneId: string,
  tokens: Record<string, string>,
): Promise<{ url?: string; rejected?: string }> {
  try {
    const raw = String(tokens.iframe_url ?? "").trim();
    if (!raw) return {};
    const v = iframeUrlAllowed(raw, IFRAME_POLICY, PORT);
    if (!v.ok) return { rejected: v.reason };
    const t = await sharedTarget(paneId);
    if (!t) return { url: v.url };
    const p = new URL(v.url);
    const tail = p.pathname.replace(/^\/+/, "");
    return {
      url: `/shared/${encodeURIComponent(paneId)}/` +
           (tail === "shared.html" ? "" : tail) + p.search,
    };
  } catch {
    return {};                                  // pane vanished
  }
}

/** The advertised view for a caller that holds only a pane id. Never throws. */
async function iframeForPane(
  paneId: string,
): Promise<{ url?: string; rejected?: string }> {
  try {
    const tokens = (await call("pane.get", { pane_id: paneId }))?.pane?.tokens ?? {};
    return await iframeFromTokens(paneId, tokens);
  } catch {
    return {};                                  // pane vanished
  }
}

/**
 * Which conversation a pane is writing, preferring the agent's own statement.
 *
 *   stream_session   a token the agent SETS, naming the file it is appending to
 *   agent_session    herdr's detection, which INFERS a session from the process
 *
 * They normally agree. They can disagree when an agent resumes an existing
 * conversation: the process is new, the file is old, and whether detection
 * re-reads or latches the id it first saw is herdr-core behaviour that neither
 * side of this integration controls. The agent that owns the file is the better
 * authority, so ask it first and fall back to detection.
 *
 * The distinction only reaches the transcript path when a pane advertises a
 * session but has no live stream socket — an agent between turns, or one that
 * has exited leaving its conversation on disk. That is exactly the case the
 * resume work creates.
 */
function sessionIdFor(pane: any): string {
  const t = pane?.tokens ?? {};
  // `stream_session` when the pane speaks the stream protocol, `pane_session`
  // when it does not. The second exists so an agent running a plain TUI can
  // still SAY which conversation it is writing — a launcher knows the id before
  // it execs, where herdr can only infer one from the screen afterwards. Same
  // precedence either way: a statement beats an inference.
  //
  // `pane_session`, not `session`: herdr's own vocabulary already uses "session"
  // for something else (session.snapshot), and a token that reads ambiguously in
  // the host's terms will be misread eventually.
  const stated = String(t.stream_session ?? t.pane_session ?? "").trim();
  if (stated) return stated;
  return String(pane?.agent_session?.value ?? "").trim();
}

/** The pane token TTL. Short on purpose: a crashed session's view expires. */
const ADVERTISE_TTL_MS = 300_000;
const ADVERTISE_REFRESH_MS = 120_000;

function advertise(paneId: string, url: string): Promise<unknown> {
  return call("pane.report_metadata", {
    pane_id: paneId, source: "herdr-web",
    tokens: { iframe_url: url }, ttl_ms: ADVERTISE_TTL_MS,
  });
}

/**
 * Keep a pane's advertisement alive for as long as the pane is.
 *
 * The token carries a TTL so a crashed session's view expires by itself. That
 * is right for the MECHANISM and wrong for the CALLER: an agent that says "here
 * is the report I built" and then carries on working has silently taken it away
 * five minutes later, with nothing anywhere to explain why the button vanished.
 * From the caller's side a TTL is not a safety property, it is a deadline they
 * were never told about.
 *
 * So the bridge renews it. The bridge is the long-lived process that already
 * knows whether the pane still exists, which makes it the only honest place for
 * this — a refresher inside the calling agent dies with the agent, and one in a
 * detached shell outlives the thing it is advertising.
 */
const advertised = new Map<string, { url: string; timer: ReturnType<typeof setInterval> }>();

function stopAdvertising(paneId: string): void {
  const e = advertised.get(paneId);
  if (!e) return;
  clearInterval(e.timer);
  advertised.delete(paneId);
}

function keepAdvertised(paneId: string, url: string): void {
  stopAdvertising(paneId);                        // replacing, not stacking
  const timer = setInterval(async () => {
    try {
      // Stop if the pane is gone, or if somebody else has taken the slot: two
      // renewers fighting over one token is the bug this replaced, from the
      // other direction.
      const pane = (await call("pane.get", { pane_id: paneId }))?.pane;
      const current = String(pane?.tokens?.iframe_url ?? "");
      if (!pane || (current && current !== url)) { stopAdvertising(paneId); return; }
      await advertise(paneId, url);
    } catch {
      stopAdvertising(paneId);                    // pane vanished, or herdr is down
    }
  }, ADVERTISE_REFRESH_MS);
  advertised.set(paneId, { url, timer });
}

async function sharedTarget(paneId: string): Promise<URL | null> {
  if (paneId === BRAIN_ID) return new URL(`http://127.0.0.1:${BRAIN_WS}/shared.html`);
  try {
    const tokens = (await call("pane.get", { pane_id: paneId }))?.pane?.tokens ?? {};
    const raw = String(tokens.iframe_url ?? "").trim();
    if (!raw) return null;
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const h = u.hostname;
    if (h !== "127.0.0.1" && h !== "localhost" && h !== "::1" && h !== "[::1]") return null;
    return u;
  } catch { return null; }
}

// ---- presence: who is watching which pane -----------------------------------
const presence = new Map<string, Set<string>>();   // paneId -> user labels
function joinPane(paneId: string, who: string) {
  if (!presence.has(paneId)) presence.set(paneId, new Set());
  presence.get(paneId)!.add(who);
  broadcastPresence();
}
function leavePane(paneId: string, who: string) {
  const s = presence.get(paneId);
  if (!s) return;
  s.delete(who);
  if (!s.size) presence.delete(paneId);
  broadcastPresence();
}
function presenceSnapshot(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of presence) out[k] = [...v];
  return out;
}
const eventClients = new Set<any>();
/** every live ws, for the admin overview and disconnect */
const liveSockets = new Set<any>();
function broadcastPresence() {
  const payload = JSON.stringify({ event: "presence", data: { presence: presenceSnapshot() } });
  for (const ws of eventClients) { try { ws.send(payload); } catch {} }
}
function broadcastQueue(m: any) {
  const payload = JSON.stringify({ event: "queue", data: { message: m } });
  for (const ws of eventClients) { try { ws.send(payload); } catch {} }
}
onMessage(broadcastQueue);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
};

interface WsData {
  kind: "events" | "terminal" | "stream" | "novnc" | "vnc";
  paneId?: string;
  /** This socket's seat in the pane's SHARED terminal session. */
  viewerId?: number;
  /** The shared session's mode, as last reported to this socket. */
  termMode?: "observe" | "control";
  /** How this pane wants attribution (resolved once at attach) — typed input prefixes only for "prefix". */
  attrFmt?: AttrFmt;
  unsub?: () => void;
  /** Terminal sessions spawn lazily on the client's `init` message. */
  started?: boolean;
  who?: string;
  /** Structured agent stream, for the chat view. */
  stream?: StreamHandle;
  /** Transcript follower, for agents with no live protocol socket. */
  tail?: TranscriptHandle;
  /** The token this socket authenticated with, so it can be cut off later. */
  authTok?: string;
  /** Upstream websockify socket, for a proxied shared display. */
  up?: WebSocket;
  wsTarget?: string;
  /** Frames that arrived before the upstream finished connecting. */
  pending?: Array<string | Uint8Array>;
  /** A vnc view: the VNC server it relays to, and the connection to it. */
  vnc?: { host: string; port: number };
  tcp?: TcpSocket;
}

const PRINTABLE = /^[^\x00-\x1f\x7f]+$/;
const SUBMIT = /[\r\n]/;

/**
 * Input is only meaningful in control mode; tell the UI instead of dropping
 * silently.
 *
 * Attribution is applied HERE, from the authenticated identity on this
 * connection, so a client cannot type as someone else.
 *
 * It goes in when the line STARTS, not at submit time, because it has to reach
 * the pty before the body does and nothing else guarantees that.
 *
 * The previous version was cleverer and wrong: on Enter it sent ctrl+a to jump
 * home, wrote the prefix, sent ctrl+e to jump back, then submitted — so the
 * typist never saw the prefix and could not backspace it away. That depends on
 * the target honouring ctrl+a, and claude-local's Ink input does not. The
 * prefix was then inserted wherever the cursor already was, which is the END,
 * and the agent received "Heybart: " instead of "bart: Hey". Silently, and only
 * on that agent.
 *
 * Writing it first depends on nothing but the order of two writes. The cost is
 * that the typist sees "bart: " appear in their line and could delete it, which
 * is a fair trade for output that is correct everywhere rather than elegant on
 * the terminals that happen to implement a motion.
 *
 * None of this is the destination: the author belongs in a field, not glued to
 * the message. A pane that advertises attr_fmt=json1 gets the envelope instead
 * (see send-queue.ts) and never sees a prefix. This path is what is left when
 * the only channel is keystrokes.
 */
function forwardInput(ws: any, d: WsData, text: string) {
  if (!d.paneId || d.viewerId === undefined) return;
  // Everyone attached to a shared session can type. When the session is only
  // WATCHING a pane something else holds, the first keystroke escalates it —
  // for everyone, since they share the one session. Seizing a pane is a
  // deliberate act, which is why it happens on a keystroke and not on opening.
  if (SharedTerm.modeOf(d.paneId) !== "control") {
    if (!SharedTerm.takeControl(d.paneId)) {
      try { ws.send(JSON.stringify({ type: "_readonly" })); } catch {}
      return;
    }
  }
  const put = (t: string) => SharedTerm.write(d.paneId!, t);

  // Live typing gets a prefix ONLY when the pane's attribution format is the legacy prefix.
  // A pane that asked for json1 (or none) must never see "<user>: " in the body: keystrokes
  // cannot form an envelope, so the correct attribution for typed input there is none at all —
  // "bart: /mcp" is a message, not a command (Ivo, 2026-09-28, twice).
  // Until the pane's format is known, assume NO prefix. Under "auto" the answer
  // depends on a token we have not read yet, and the two wrong guesses are not
  // equal: guessing "prefix" on a json1 pane reproduces the bug — a stray
  // "bart: " on the first line typed after attach, which is a broken command if
  // that line is a slash command. Guessing "none" only loses attribution on
  // keystrokes, which a json1 pane cannot carry anyway.
  const fmt = d.attrFmt ?? (ATTRIBUTION === "prefix" ? "prefix" : "none");
  const prefix = fmt === "prefix" && d.who && d.who !== "operator" ? `${d.who}: ` : "";
  if (!prefix) { put(text); return; }

  // Whether the line already has content is a property of the LINE, and the
  // line is shared: two people typing into one prompt append to one buffer, so
  // a per-socket flag would prefix the same line twice. First typist names it.
  const had = SharedTerm.lineHasContent(d.paneId);

  if (SUBMIT.test(text)) {
    // The prefix is already in the line if there was anything to attribute.
    // A bare Enter stays bare, so a submit on an empty line adds nothing.
    const [before, ...rest] = text.split(/([\r\n])/);
    if (before) {
      if (!had && PRINTABLE.test(before)) put(prefix);
      put(before);
    }
    put(rest.join(""));
    SharedTerm.setLineHasContent(d.paneId, false);
    return;
  }

  // First printable character of a line carries the prefix in front of it.
  if (PRINTABLE.test(text)) {
    if (!had) put(prefix);
    SharedTerm.setLineHasContent(d.paneId, true);
  }
  put(text);
}

const server = Bun.serve<WsData>({
  hostname: HOST,
  port: PORT,

  async fetch(req, srv) {

    // Another local server's URL space: proxied before ANY of this bridge's gates apply.

    const proxied = await passthrough(req);

    if (proxied) return proxied;

    if (COOKIE_AUTH) {

      const u0 = new URL(req.url);

      if (req.method === "POST" && u0.pathname === "/login") {

        let raw = "";

        const ct = req.headers.get("content-type") || "";

        try {

          if (ct.includes("json")) raw = String(((await req.json()) as any)?.token ?? "");

          else raw = String((await req.formData()).get("token") ?? "");

        } catch { raw = ""; }

        const tok = tokenFromPasted(raw);

        if (tok && cookieable(tok)) {

          return new Response(null, { status: 303, headers: { location: "/", "set-cookie": setAuthCookie(req, tok), "cache-control": "no-store", "referrer-policy": "no-referrer" } });

        }

        return new Response(null, { status: 303, headers: { location: "/?err=1", "cache-control": "no-store" } });

      }

      if (req.method === "GET" && u0.pathname === "/logout") {

        return new Response(null, { status: 303, headers: { location: "/", "set-cookie": clearAuthCookie(req), "cache-control": "no-store" } });

      }

      // A page visit carrying ?token= for a named user: move the token into the cookie and

      // redirect to the clean URL, so it never sits in the address bar, history or a screenshot.

      const qtok = u0.searchParams.get("token");

      if (qtok && req.method === "GET" && (u0.pathname === "/" || u0.pathname === "/index.html")

          && (req.headers.get("accept") || "").includes("text/html") && cookieable(qtok)) {

        return new Response(null, { status: 303, headers: { location: u0.pathname, "set-cookie": setAuthCookie(req, qtok), "cache-control": "no-store", "referrer-policy": "no-referrer" } });

      }

    }

    if (new URL(req.url).pathname === "/" && !authed(req)) {

      if (LOGIN_PAGE) return loginPage(new URL(req.url).searchParams.get("err") === "1");

      if (UNAUTH_REDIRECT) return Response.redirect(UNAUTH_REDIRECT, 302);

    }
    // Claim-on-first-use, enforced before routing so it covers websockets too.
    const pin = pinGate(req);
    if (pin.deny) {
      return new Response(JSON.stringify({ error: "this link has already been claimed" }), {
        status: 401,
        headers: { "content-type": "application/json", "referrer-policy": "no-referrer" },
      });
    }
    // Every response gets these, rather than each handler remembering to.
    // Referrer-Policy matters most: the token lives in the query string, so any
    // outbound navigation carrying a Referer would hand the URL — and with it
    // control of this machine's shells — to a third party. Individual links
    // already set rel=noreferrer; this covers everything that does not.
    const res = await handleRequest(req, srv);
    if (!res) return res as any;
    try {
      res.headers.set("referrer-policy", "no-referrer");
      res.headers.set("x-content-type-options", "nosniff");
      res.headers.set("x-frame-options", "SAMEORIGIN");
      if (pin.setCookie) res.headers.append("set-cookie", pin.setCookie);
    } catch { /* some responses have immutable headers; not worth failing over */ }
    return res;
  },

  websocket: {
    open(ws) {
      const d = ws.data;
      liveSockets.add(ws);
      if (d.kind === "events") {
        // Lifecycle events that matter for a dashboard. Names verified
        // against the schema's Subscription enum.
        const types = [
          "workspace.created", "workspace.updated", "workspace.renamed",
          "workspace.closed", "workspace.focused",
          "tab.created", "tab.closed", "tab.renamed", "tab.focused",
          "pane.created", "pane.closed", "pane.updated", "pane.focused",
          "pane.exited", "pane.agent_detected",
          "layout.updated",
        ];
        eventClients.add(ws);
        try { ws.send(JSON.stringify({ event: "presence", data: { presence: presenceSnapshot() } })); } catch {}

        // Push the resident fleet snapshot: initial + on every change.
        const off = onFleet((fleet) => {
          try { ws.send(JSON.stringify({ event: "fleet", data: { fleet } })); } catch {}
        });
        try { ws.send(JSON.stringify({ event: "fleet", data: { fleet: getFleet() } })); } catch {}

        const unsubEvents = subscribe(
          types.map((t) => ({ type: t })),
          (evt) => { try { ws.send(JSON.stringify(evt)); } catch {} },
          (reason) => {
            try { ws.send(JSON.stringify({ event: "_bridge_closed", data: { reason } })); } catch {}
          },
        );
        d.unsub = () => { off(); unsubEvents(); };
        return;
      }

      // Terminal sessions are NOT spawned here. We wait for the client's
      // {type:"init",cols,rows,mode} so the PTY opens at the browser's real
      // geometry and in the mode the user asked for. Spawning at open with a
      // guessed 120x40 makes the first paint wrap incorrectly.
      if (d.kind === "stream" && d.paneId) {
        joinPane(d.paneId, d.who || "operator");
        void (async () => {
          const cap = await detectStream(d.paneId!);
          if (!cap) {
            // Fall back to the on-disk transcript before giving up.
            let path: string | null = null, sid = "", paneAgent = "";
            try {
              const pane = (await call("pane.get", { pane_id: d.paneId! }))?.pane;
              sid = sessionIdFor(pane);
              paneAgent = String(pane?.agent ?? "");
              if (sid) path = await findTranscript(sid);
            } catch { /* pane vanished */ }
            if (!path) {
              try { ws.send(JSON.stringify({ type: "_nostream" })); ws.close(1000, "no stream"); } catch {}
              return;
            }
            const t = followTranscript(path, { session: sid, agent: paneAgent });
            d.tail = t;
            t.onFrame((f) => { try { ws.send(JSON.stringify(f)); } catch {} });
            t.onClose((reason) => {
              try { ws.send(JSON.stringify({ type: "_closed", reason })); ws.close(1000, reason); } catch {}
            });
            return;
          }
          // A live stream carries no history: the agent sends what happens from
          // now on. For a RESUMED conversation that is most of it — the prior
          // messages are on disk and the pane would render as if the session had
          // just begun. So if the pane names a session we can find a transcript
          // for, anchor history at the file's size AT CONNECT TIME and let the
          // client page backwards through it exactly as it does for a
          // transcript-backed pane. Everything before that offset is history;
          // everything the stream sends is live.
          //
          // The client already understands `historyFrom` on a ready frame — this
          // is the half that was missing, and it was missing on our side of the
          // socket, not the agent's.
          let anchor = 0;
          try {
            const sid2 = sessionIdFor((await call("pane.get", { pane_id: d.paneId! }))?.pane);
            const p2 = sid2 ? await findTranscript(sid2) : null;
            if (p2) anchor = (await stat(p2)).size;
          } catch { /* no transcript for this pane: nothing to page back through */ }

          const h = openStream(cap, { fromSeq: 0, client: `herdr-web/${d.who}` });
          d.stream = h;
          h.onFrame((f) => {
            // Augment only the ready frame, and only when we found something to
            // offer. An agent that sends its own historyFrom keeps it.
            //
            // AND only when the agent replayed NOTHING. from_seq=0 asks for the
            // whole buffer, so a pane whose agent has been running replays
            // frames that are ALSO in the transcript below this anchor — paging
            // back would then show the messages already on screen a second time.
            // ready.seq is the high-water mark of that replay, so seq 0 means
            // the buffer was empty and the anchor is exactly the boundary.
            //
            // The cost is that a resumed pane loses its history again once it
            // has taken a turn. That is the honest trade: there is no id shared
            // between a transcript record and a live frame to deduplicate on,
            // and inventing one is a contract across two codebases that would
            // drift silently. Showing nothing is recoverable; showing a
            // conversation twice is a bug the user has to interpret.
            const replayed = Number(f?.seq ?? 0) > 0;
            if (anchor > 0 && !replayed && f?.type === "ready" && f.historyFrom === undefined) {
              f = { ...f, historyFrom: anchor };
            }
            try { ws.send(JSON.stringify(f)); } catch {}
          });
          h.onClose((reason) => {
            try { ws.send(JSON.stringify({ type: "_closed", reason })); ws.close(1000, reason); } catch {}
          });
        })();
        return;
      }

      // A vnc view speaks plain RFB over TCP: noVNC's frames are relayed to it
      // as bytes, so no websockify is needed in front of it.
      if (d.kind === "vnc" && d.vnc) {
        d.pending = [];
        const tcp = tcpConnect(d.vnc.port, d.vnc.host);
        d.tcp = tcp;
        tcp.on("connect", () => {
          for (const m of d.pending ?? []) { try { tcp.write(m); } catch {} }
          d.pending = [];
        });
        tcp.on("data", (b: Buffer) => { try { ws.send(new Uint8Array(b)); } catch {} });
        tcp.on("close", () => { try { ws.close(); } catch {} });
        tcp.on("error", () => { try { ws.close(1011, "view not reachable"); } catch {} });
        return;
      }

      if (d.kind === "novnc" && d.wsTarget) {
        if (d.paneId === BRAIN_ID) { brainViewers++; armBrainIdle(); }
        // RFB is binary and starts talking immediately, so anything the viewer
        // sends before the upstream is ready must be held, not dropped — losing
        // a handshake byte wedges the session with no error anywhere.
        d.pending = [];
        const up = new WebSocket(d.wsTarget);
        up.binaryType = "arraybuffer";
        d.up = up;
        up.onopen = () => {
          for (const m of d.pending ?? []) { try { up.send(m); } catch {} }
          d.pending = [];
        };
        up.onmessage = (ev: any) => {
          try {
            ws.send(ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : ev.data);
          } catch {}
        };
        up.onclose = () => { try { ws.close(); } catch {} };
        up.onerror = () => { try { ws.close(1011, "shared display unreachable"); } catch {} };
        return;
      }

      if (d.kind === "terminal" && d.paneId) {
        joinPane(d.paneId, d.who || "operator");
        ws.send(JSON.stringify({ type: "_ready", you: d.who || "operator" }));
      }
    },

    async message(ws, raw) {
      const d = ws.data;

      if (d.kind === "vnc") {
        const payload = typeof raw === "string" ? Buffer.from(raw) : new Uint8Array(raw as any);
        if (d.tcp && !d.tcp.connecting) { try { d.tcp.write(payload); } catch {} }
        else d.pending?.push(payload);
        return;
      }

      if (d.kind === "novnc") {
        const payload = typeof raw === "string" ? raw : new Uint8Array(raw as any);
        if (d.up && d.up.readyState === 1) { try { d.up.send(payload); } catch {} }
        else d.pending?.push(payload);
        return;
      }

      if (d.kind === "stream") {
        const txt = typeof raw === "string" ? raw : Buffer.from(raw as any).toString("utf8");
        let m: any; try { m = JSON.parse(txt); } catch { return; }
        // The author is OURS, from the authenticated connection — never the
        // client's claim (docs/PROTOCOL.md §3).
        const who = d.who || "operator";

        // A transcript-backed pane has no protocol channel back to the agent —
        // a file is a record, not a way in. The reply still has to arrive, so it
        // goes the only way available: as pane input, through the same queue the
        // REST path uses. Without this the say was silently dropped while the
        // composer cleared, which looked exactly like a broken send button.
        if (!d.stream) {
          if (d.tail && d.paneId && m.type === "say") {
            const text = String(m.text ?? "");
            if (text.trim()) {
              try {
                const q = enqueueSay(d.paneId, who, text, await attrFmtFor(d.paneId));
                ws.send(JSON.stringify({ type: "_queued", id: q.id, state: q.state }));
              } catch (e) {
                ws.send(JSON.stringify({
                  type: "_sayfailed",
                  reason: e instanceof Error ? e.message : String(e),
                }));
              }
            }
          }
          return;
        }
        if (m.type === "say") d.stream.say(who, String(m.text ?? ""));
        else if (m.type === "permission_reply")
          d.stream.permissionReply(String(m.request_id), m.decision === "allow" ? "allow" : "deny", who);
        else if (m.type === "question_reply")
          d.stream.questionReply(String(m.request_id), m.answers ?? {}, who, !!m.declined);
        else if (m.type === "interrupt") d.stream.interrupt(who);
        return;
      }

      if (d.kind !== "terminal" || !d.paneId) return;

      const text = typeof raw === "string" ? raw : Buffer.from(raw as any).toString("utf8");

      // Control frames are JSON; anything else is literal keystrokes.
      let msg: any = null;
      if (text.startsWith("{")) { try { msg = JSON.parse(text); } catch { msg = null; } }

      if (msg?.type === "init") {
        if (d.started) return;
        d.started = true;

        // Join the pane's SHARED session rather than opening one of our own.
        // herdr permits a single attached client per terminal; the bridge is
        // that client, and every viewer here is a seat at it. Two people can
        // therefore both type and both watch, which one herdr session per
        // socket could never do — the second attach was refused outright.
        d.viewerId = SharedTerm.viewerId();
        const mode = SharedTerm.join(d.paneId, {
          id: d.viewerId,
          cols: Number(msg.cols) || 80,
          rows: Number(msg.rows) || 24,
          onData: (bytes) => { try { ws.send(bytes); } catch {} },
          onMode: (m) => {
            d.termMode = m;
            try { ws.send(JSON.stringify({ type: "_attached", mode: m })); } catch {}
          },
          onClose: (reason) => {
            try { ws.send(JSON.stringify({ type: "_closed", reason })); } catch {}
            try { ws.close(1000, String(reason).slice(0, 120)); } catch {}
          },
        });
        d.termMode = mode;

        // Resolve the pane's format for TYPED input now — typedAttrFmtFor, not
        // attrFmtFor. A submitted message must name its author somewhere; a
        // keystroke must not be edited, so a pane that advertises nothing gets no
        // prefix rather than the legacy default. Same asymmetry as in
        // forwardInput: only an explicit "prefix" is safe to assume before the
        // token has been read.
        d.attrFmt = ATTRIBUTION === "prefix" ? "prefix" : undefined;
        void typedAttrFmtFor(d.paneId!).then((f) => { d.attrFmt = f; }).catch(() => {});
        try { ws.send(JSON.stringify({ type: "_attached", mode })); } catch {}
        return;
      }

      if (d.viewerId === undefined) return; // not initialised yet

      if (msg?.type === "resize") {
        SharedTerm.resize(d.paneId, d.viewerId, Number(msg.cols) || 80, Number(msg.rows) || 24);
        return;
      }
      if (msg?.type === "scroll") {
        SharedTerm.scroll(d.paneId, msg.direction === "down" ? "down" : "up", msg.lines ?? 3);
        return;
      }
      if (msg?.type === "input")  { forwardInput(ws, d, msg.text ?? ""); return; }

      forwardInput(ws, d, text);
    },

    close(ws) {
      liveSockets.delete(ws);
      eventClients.delete(ws);
      ws.data.stream?.close();
      ws.data.tail?.close();
      if (ws.data.up) { try { ws.data.up.close(); } catch {} }
      if (ws.data.tcp) { try { ws.data.tcp.destroy(); } catch {} }
      if (ws.data.kind === "novnc" && ws.data.paneId === BRAIN_ID) {
        brainViewers = Math.max(0, brainViewers - 1);
        armBrainIdle();
      }
      ws.data.unsub?.();
      // Leave the shared session. The LAST viewer out closes it — a session
      // left holding a pane nobody is watching would block herdr's own TUI from
      // attaching without a takeover, so every exit path has to come through
      // here, including this one, which also runs on an error close.
      if (ws.data.kind === "terminal" && ws.data.paneId && ws.data.viewerId !== undefined) {
        SharedTerm.leave(ws.data.paneId, ws.data.viewerId);
      }
      if ((ws.data.kind === "terminal" || ws.data.kind === "stream") && ws.data.paneId) {
        leavePane(ws.data.paneId, ws.data.who || "operator");
      }
    },
  },
});

/**
 * Who may load a framed display (a pane's shared display or an extra view).
 * The iframe cannot set headers, and its subrequests carry no query token, so
 * the entry request mints a path-scoped cookie the rest ride on. A
 * cookie-signed-in viewer has no token to put in the iframe URL; the session
 * cookie is Path=/ so every subrequest carries it too.
 */
function frameAuth(req: Request, url: URL, cookieName: string): { ok: boolean; qTok: string | null; viaQuery: boolean } {
  const cookies = req.headers.get("cookie") ?? "";
  const hasCookie = cookies.split(";").some((c) => {
    const [k, v] = c.trim().split("=");
    return k === cookieName && identity.resolve(decodeURIComponent(v ?? "")) !== null;
  });
  const qTok = url.searchParams.get("token");
  const viaQuery = qTok !== null && identity.resolve(qTok) !== null;
  const viaSession = identity.resolve(cookieToken(req)) !== null;
  return { ok: hasCookie || viaQuery || viaSession, qTok, viaQuery };
}

function tokenOf(req: Request): string {
  return new URL(req.url).searchParams.get("token") || req.headers.get("x-herdr-token") || cookieToken(req) || "";
}

/**
 * Cut off every live socket holding a token that no longer resolves.
 *
 * Without this, revoking a link only stops the NEXT request — an already-open
 * terminal or chat socket keeps streaming, so the device you meant to cut off
 * carries on watching, and typing, indefinitely. Revocation that leaves the
 * existing connection alive is not revocation.
 *
 * 4001 is a private close code the client recognises so it can say what
 * happened and stop trying to reconnect.
 */
function evictRevoked(reason = "link revoked"): number {
  let n = 0;
  for (const ws of liveSockets) {
    const tok = (ws as any)?.data?.authTok;
    if (!tok) continue;
    if (identity.resolve(tok)) continue;
    try { (ws as any).close(4001, reason); } catch {}
    n++;
  }
  if (n) console.log(`[expose] evicted ${n} live connection(s) on a dead token`);
  return n;
}

// Expiry is silent by nature, so sweep for it rather than waiting for traffic.
setInterval(() => evictRevoked("link expired"), 15_000);

const PIN_COOKIE = "hw_claim";

/**
 * A pinned token belongs to whoever opens it first; everyone else is refused,
 * even holding the same token. The claimant is remembered with an HttpOnly
 * cookie, so a leaked URL is useless once it has been used.
 *
 * The claim is taken on the first authenticated API request, NOT on the HTML.
 * Link previews matter here: paste the URL into a chat app and its crawler
 * fetches the page, which would otherwise burn the link before the human ever
 * taps it. A crawler does not run the app's JS, so it never reaches /api.
 */
function pinGate(req: Request): { deny: boolean; setCookie?: string } {
  const url = new URL(req.url);
  const token = url.searchParams.get("token") || req.headers.get("x-herdr-token");
  if (!token) return { deny: false };
  const st = identity.pinState(token);
  if (!st || !st.pinned) return { deny: false };

  const cookies = req.headers.get("cookie") ?? "";
  const mine = cookies.split(";")
    .map((c) => c.trim().split("="))
    .find(([k]) => k === PIN_COOKIE)?.[1];

  if (st.bound) return { deny: mine !== st.bound };

  // Unclaimed. Only an API call (or a websocket) claims it.
  const claimable = url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws/");
  if (!claimable) return { deny: false };
  const secret = identity.claimEphemeral(token);
  if (!secret) return { deny: true };          // lost a race to a concurrent claim
  console.log(`[expose] link claimed — further openers will be refused`);
  return {
    deny: false,
    setCookie: `${PIN_COOKIE}=${secret}; Path=/; HttpOnly;${secureAttr(req)} SameSite=Lax; Max-Age=86400`,
  };
}

async function handleRequest(req: Request, srv: any): Promise<Response | undefined> {
    const url = new URL(req.url);

    // --- WebSocket upgrades -------------------------------------------------
    if (url.pathname === "/ws/events") {
      const u = whoami(req);
      if (!u) return new Response("unauthorized", { status: 401 });
      if (srv.upgrade(req, { data: { kind: "events", who: Identity.label(u), authTok: tokenOf(req) } })) return undefined as any;
      return new Response("upgrade failed", { status: 400 });
    }
    if (url.pathname.startsWith("/ws/stream/")) {
      const u = whoami(req);
      if (!u) return new Response("unauthorized", { status: 401 });
      const paneId = decodeURIComponent(url.pathname.slice("/ws/stream/".length));
      if (srv.upgrade(req, { data: { kind: "stream", paneId, who: Identity.label(u), authTok: tokenOf(req) } }))
        return undefined as any;
      return new Response("upgrade failed", { status: 400 });
    }

    if (url.pathname.startsWith("/ws/terminal/")) {
      if (!authed(req)) return new Response("unauthorized", { status: 401 });
      const u = whoami(req);
      if (!u) return new Response("unauthorized", { status: 401 });
      const paneId = decodeURIComponent(url.pathname.slice("/ws/terminal/".length));
      if (srv.upgrade(req, { data: { kind: "terminal", paneId, who: Identity.label(u), authTok: tokenOf(req) } })) return undefined as any;
      return new Response("upgrade failed", { status: 400 });
    }

    // --- Shared display proxy ----------------------------------------------
    // Serves the pane's noVNC surface through THIS origin, so it rides whatever
    // tunnel the viewer already came in on. Without it the browser modal only
    // ever worked for a viewer on the same host as herdr-web.
    // An extra view's VNC server, shown in herdr-web's own noVNC viewer. Same
    // authentication as a pane display below; the page is our shim with
    // input=free, its modules come from NOVNC_ROOT, and the socket is relayed
    // to the configured host:port as plain TCP.
    if (url.pathname.startsWith("/views/")) {
      const rest = url.pathname.slice("/views/".length);
      const cut = rest.indexOf("/");
      const id = cut === -1 ? rest : rest.slice(0, cut);
      const sub = cut === -1 ? "" : rest.slice(cut + 1);
      const v = VIEWS.views.find((x) => x.id === id);
      if (!v || v.kind !== "vnc") return new Response("no such view", { status: 404 });
      const cookieName = `hw_view_${id.replace(/[^A-Za-z0-9]/g, "_")}`;
      const { ok, qTok, viaQuery } = frameAuth(req, url, cookieName);
      if (!ok) return new Response("unauthorized", { status: 401 });

      if (sub === "websockify") {
        if (srv.upgrade(req, { data: { kind: "vnc", vnc: { host: v.host, port: v.port }, authTok: tokenOf(req) } })) return undefined as any;
        return new Response("upgrade failed", { status: 400 });
      }
      let file: string;
      if (sub === "" || sub === "index.html") file = SHIM_PAGE;
      else {
        const safe = normalize(sub).replace(/^(\.\.[/\\])+/, "");
        file = join(NOVNC_ROOT, safe);
        if (!file.startsWith(NOVNC_ROOT + "/")) return new Response("not found", { status: 404 });
      }
      if (!existsSync(file)) {
        return new Response(file === SHIM_PAGE || existsSync(NOVNC_ROOT) ? "not found"
          : `noVNC is not installed at ${NOVNC_ROOT} (set NOVNC_ROOT)`, { status: file === SHIM_PAGE ? 500 : 404 });
      }
      const headers = new Headers({ "cache-control": "no-cache" });
      headers.set("content-type", MIME[extname(file)] ?? "application/octet-stream");
      if (file === SHIM_PAGE && viaQuery && qTok) {
        headers.append("set-cookie",
          `${cookieName}=${encodeURIComponent(qTok)}; Path=/views/${encodeURIComponent(id)}; ` +
          `HttpOnly;${secureAttr(req)} SameSite=Lax; Max-Age=28800`);
      }
      return new Response(Bun.file(file), { headers });
    }

    if (url.pathname.startsWith("/shared/")) {
      const rest = url.pathname.slice("/shared/".length);
      const cut = rest.indexOf("/");
      const paneId = decodeURIComponent(cut === -1 ? rest : rest.slice(0, cut));
      const sub = cut === -1 ? "" : rest.slice(cut + 1);

      const cookieName = `hw_shared_${paneId.replace(/[^A-Za-z0-9]/g, "_")}`;
      const { ok, qTok, viaQuery } = frameAuth(req, url, cookieName);
      if (!ok) return new Response("unauthorized", { status: 401 });

      const target = await sharedTarget(paneId);
      if (!target) return new Response("this pane is not sharing a display", { status: 404 });

      // WebSocket: accept here, dial websockify in open(), relay both ways.
      if (sub === "websockify" || sub.endsWith("/websockify")) {
        const wsTarget = `${target.protocol === "https:" ? "wss:" : "ws:"}//${target.host}/websockify`;
        if (srv.upgrade(req, { data: { kind: "novnc", paneId, wsTarget, authTok: tokenOf(req) } })) return undefined as any;
        return new Response("upgrade failed", { status: 400 });
      }

      // The shim itself, served from OUR origin so its relative imports resolve
      // back through this proxy.
      const isEntry = sub === "" || sub === "index.html" || sub === "shared.html";
      const upstream = new URL(isEntry ? "/shared.html" : `/${sub}`, target.origin);
      let res: Response;
      try {
        res = await fetch(upstream, { signal: AbortSignal.timeout(8000) });
      } catch {
        return new Response("shared display is not reachable", { status: 502 });
      }
      const headers = new Headers();
      const ct = res.headers.get("content-type");
      if (ct) headers.set("content-type", ct);
      headers.set("cache-control", "no-cache");
      if (isEntry && viaQuery && qTok) {
        headers.append("set-cookie",
          `${cookieName}=${encodeURIComponent(qTok)}; Path=/shared/${encodeURIComponent(paneId)}; ` +
          `HttpOnly;${secureAttr(req)} SameSite=Lax; Max-Age=28800`);
      }
      return new Response(res.body, { status: res.status, headers });
    }

    // --- JSON API -----------------------------------------------------------
    if (url.pathname.startsWith("/api/")) {
      // ONE unauthenticated probe, deliberately minimal: is anyone viewing this
      // pane in herdr-web? A tool running in a pane needs this to know whether a
      // window it opens on the physical desktop is visible to the person
      // watching — and making it read the admin token to find out would be a far
      // worse trade. It answers a single boolean about a pane the caller already
      // names, and discloses no viewer names, no other panes, and nothing about
      // what any of them contain.
      if (url.pathname === "/api/viewing") {
        const paneId = url.searchParams.get("pane_id");
        if (!paneId) return Response.json({ error: "pane_id required" }, { status: 400 });
        return Response.json({ pane_id: paneId, viewing: (presence.get(paneId)?.size ?? 0) > 0 });
      }

      if (!authed(req) && !(PANE_SCOPED.has(url.pathname) && paneScope(req))) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }

      // Does a vnc view's server answer? The frame says "not reachable" instead
      // of an empty viewer when it does not.
      // With no id, every view at once.
      if (url.pathname === "/api/views/status") {
        const id = url.searchParams.get("id");
        if (id === null) return Response.json({ views: await Promise.all(VIEWS.views.map(viewStatus)) });
        const v = VIEWS.views.find((x) => x.id === id);
        if (!v) return Response.json({ error: "no such view" }, { status: 404 });
        return Response.json(await viewStatus(v));
      }

      if (url.pathname === "/api/sessions") {

        if (!RESUME_ENABLED) return Response.json({ error: "not found" }, { status: 404 });

        try {
          const sessions = await listSessions();
          const openIn = await openSessions();
          return Response.json({ sessions: sessions.map((s) => ({ ...s, open_in: openIn.get(s.id) ?? null })) });
        }

        catch (e: any) { return Response.json({ error: String(e?.message || e) }, { status: 502 }); }

      }


      // Reopen a conversation in a NEW tab in one call: what the "+" dialog's picker does in two
      // (tab.create, then the launch command), for a host that has no dialog. Same contract.
      if (url.pathname === "/api/resume" && req.method === "POST") {
        if (!RESUME_ENABLED) return Response.json({ error: "not found" }, { status: 404 });
        let b: any;
        try { b = await req.json(); } catch { return Response.json({ error: "invalid JSON body" }, { status: 400 }); }
        const sid = typeof b?.session_id === "string" ? b.session_id : "";
        const wsId = typeof b?.workspace_id === "string" ? b.workspace_id : "";
        if (!SESSION_ID_RE.test(sid)) return Response.json({ error: "session_id required" }, { status: 400 });
        if (!wsId) return Response.json({ error: "workspace_id required" }, { status: 400 });
        const cmd = resumeCommand(DEFAULT_LAUNCH_CMD, sid, LOCK_LAUNCH && b?.skip_permissions === true);
        if (!cmd) return Response.json({ error: "no launch command configured (HERDR_WEB_DEFAULT_LAUNCH_CMD)" }, { status: 409 });
        // Two writers corrupt one transcript: refuse a conversation a pane already holds.
        const held = (await openSessions()).get(sid);
        if (held) return Response.json({ error: `already open in pane ${held}`, open_in: held }, { status: 409 });
        // Default to where that workspace's sessions already run.
        const cwd = (typeof b?.cwd === "string" && b.cwd) || getFleet().find((f) => f.workspace_id === wsId)?.cwd || "";
        if (!cwd) return Response.json({ error: "cwd required (workspace has no session to take it from)" }, { status: 400 });
        let label = typeof b?.label === "string" ? b.label.trim().slice(0, 90) : "";
        if (!label) label = (await listSessions().catch(() => [])).find((s) => s.id === sid)?.title?.slice(0, 90) || "";
        try {
          const res: any = await call("tab.create", { workspace_id: wsId, cwd, label: label || null, focus: false });
          const paneId = res?.root_pane?.pane_id ?? res?.pane?.pane_id;
          if (!paneId) return Response.json({ error: "tab.create returned no pane" }, { status: 502 });
          await new Promise((r) => setTimeout(r, 1500));   // let the shell come up, as the dialog does
          await call("pane.send_input", { pane_id: paneId, text: cmd, keys: ["enter"] });
          try { await refreshFleet(); } catch {}
          return Response.json({ pane_id: paneId, tab_id: res?.tab?.tab_id ?? res?.root_pane?.tab_id ?? null, session_id: sid });
        } catch (e: any) {
          return Response.json({ error: String(e?.message || e) }, { status: 502 });
        }
      }

      if (url.pathname === "/api/health") {
        try {
          const pong = await call("ping");
          return Response.json({ ok: true, herdr: pong, socket: socketPath() });
        } catch (err: any) {
          return Response.json({ ok: false, error: err.message }, { status: 502 });
        }
      }

      // Aggregated snapshot the dashboard boots from.
      // ---- admin-only surface -------------------------------------------
      if (url.pathname.startsWith("/api/admin/")) {
        const u = whoami(req)!;
        if (!u.isAdmin) {
          return Response.json({ error: "admin only" }, { status: 403 });
        }

        if (url.pathname === "/api/admin/overview") {
          const conns: Array<Record<string, unknown>> = [];
          for (const ws of liveSockets) {
            conns.push({ kind: ws.data?.kind, who: ws.data?.who,
                         pane_id: ws.data?.paneId ?? null,
                         mode: ws.data?.termMode ?? null });
          }
          return Response.json({
            connections: conns,
            presence: presenceSnapshot(),
            queues: allPending(),
            users: identity.names(),
          });
        }

        if (req.method === "POST" && url.pathname === "/api/admin/release-control") {
          const { pane_id } = (await req.json().catch(() => ({}))) as any;
          if (!pane_id) return Response.json({ error: "pane_id required" }, { status: 400 });
          // One shared session per pane now, so this releases the pane itself
          // rather than one person's grip on it — which is what an admin asking
          // to free a pane wants, and everyone watching is told.
          const n = SharedTerm.release(String(pane_id), "control released by admin");
          return Response.json({ released: n });
        }

        if (req.method === "POST" && url.pathname === "/api/admin/clear-queue") {
          const { pane_id } = (await req.json().catch(() => ({}))) as any;
          if (!pane_id) return Response.json({ error: "pane_id required" }, { status: 400 });
          return Response.json({ cleared: clearQueue(pane_id) });
        }

        if (req.method === "POST" && url.pathname === "/api/admin/disconnect") {
          const { who } = (await req.json().catch(() => ({}))) as any;
          if (!who) return Response.json({ error: "who required" }, { status: 400 });
          let n = 0;
          for (const ws of [...liveSockets]) {
            if (ws.data?.who === who) {
              // Closing the socket is enough: the close handler leaves the
              // shared session, and the last one out releases the pane.
              try { ws.close(1000, "disconnected by admin"); n++; } catch {}
            }
          }
          return Response.json({ disconnected: n, who });
        }

        return Response.json({ error: "not found" }, { status: 404 });
      }

      if (url.pathname === "/api/whoami") {
        const u = whoami(req)!;
        return Response.json({
          name: u.name, label: Identity.label(u), isAdmin: u.isAdmin,
          multiuser: identity.multiuser, users: identity.multiuser ? identity.names() : [],
          canDestroy: u.isAdmin, canClose: !u.guest, adminOnly: [...ADMIN_ONLY],
          defaultLaunchCmd: DEFAULT_LAUNCH_CMD,
          lockLaunch: LOCK_LAUNCH,
          cdpMode: CDP_MODE,
          autoOpen: AUTO_OPEN,
          autoInput: AUTO_INPUT,
          // A url view refused by the iframe policy is still listed, with the
          // reason, so its button can say why instead of vanishing.
          views: VIEWS.views.map((v) => {
            if (v.kind === "vnc") return { id: v.id, label: v.label, icon: v.icon, kind: "vnc", resize: v.resize };
            const ok = iframeUrlAllowed(v.url, IFRAME_POLICY, PORT);
            return { id: v.id, label: v.label, icon: v.icon, kind: "url",
                     url: ok.ok ? ok.url : null, rejected: ok.ok ? null : ok.reason };
          }),
          agentName: AGENT_NAME,
          altUiUrl: ALT_UI_URL || null,
          altUiLabel: ALT_UI_LABEL,
          defaultView: DEFAULT_VIEW,
          resume: RESUME_ENABLED,
        });
      }

      // Attributed group-chat message. The prefix is applied server-side from
      // the AUTHENTICATED identity — never from the request body.
      if (url.pathname === "/api/say" && req.method === "POST") {
        const u = whoami(req)!;
        let body: any;
        try { body = await req.json(); } catch {
          return Response.json({ error: "invalid JSON body" }, { status: 400 });
        }
        const { pane_id, text } = body ?? {};
        if (typeof pane_id !== "string" || typeof text !== "string" || !text.trim()) {
          return Response.json({ error: "pane_id and non-empty text required" }, { status: 400 });
        }
        const m = enqueueSay(pane_id, u.name, text, await attrFmtFor(pane_id));
        return Response.json({ queued: m.id, state: m.state, pending: pendingFor(pane_id).length });
      }

      // Does this pane's agent advertise herdr-agent-stream/1? Resolve the pane
      // ONCE and feed all four consumers from it — the stream capability, the
      // transcript session, the advertised view, and the TUI flag.
      //
      // Each of those used to fetch the pane independently: four pane.get for
      // one pane. That is invisible on a live pane and a storm on a dead one —
      // a vanished id fast-fails all four within the same few milliseconds, and
      // the client re-asks every 5s for as long as the card stays open (web/
      // app.js: a setInterval on the selected pane). One stale pane produced
      // 9,022 failed pane.get in a single 3.5h window on 2026-09-29. Resolving
      // once makes a live pane four round trips cheaper, and lets a dead one
      // say so instead of failing four more times.
      if (url.pathname === "/api/capability") {
        const paneId = url.searchParams.get("pane_id");
        if (!paneId) return Response.json({ error: "pane_id required" }, { status: 400 });

        let pane: any = null;
        let gone = false;
        try {
          pane = (await call("pane.get", { pane_id: paneId }))?.pane;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Name the pane in the log. Without this line an id is unrecoverable
          // from disk — herdr's request log carries no params and the bridge log
          // holds only its startup banner — which is why the 2026-09-29 storm
          // had to be reconstructed from call-cluster arithmetic instead of read
          // off a line. One line, and the next one names itself.
          if (/pane_not_found|invalid_request/.test(msg)) {
            gone = true;
            console.warn(`[capability] pane gone: ${paneId} — ${msg}`);
          } else {
            console.warn(`[capability] pane.get failed for ${paneId}: ${msg}`);
          }
        }
        // herdr ANSWERED: there is no such pane. Say so with a status the client
        // can act on, rather than degrading into four more doomed lookups and a
        // 200 that reads like a live pane which simply has no features. A
        // transport error is deliberately NOT this: that falls through to the
        // degraded response below and is retried on the next poll.
        if (gone) {
          return Response.json(
            { error: "pane not found", pane_id: paneId, gone: true },
            { status: 404 },
          );
        }

        const tokens = (pane?.tokens ?? {}) as Record<string, string>;

        const cap = detectStreamFromPane(pane);
        // No live socket? A claude pane still has a transcript on disk, which is
        // enough to render the conversation read-only. Chat then works for every
        // claude pane rather than only those wired for the protocol.
        let transcript: { path: string; session: string } | null = null;
        if (!cap) {
          try {
            const sid = sessionIdFor(pane);
            if (sid) {
              const path = await findTranscript(sid);
              if (path) transcript = { path, session: sid };
            }
          } catch { /* pane vanished */ }
        }

        // An agent advertises a view the same way it advertises a stream:
        // a pane metadata token. Same discovery path, same TTL semantics.
        const resolved = await iframeFromTokens(paneId, tokens);
        const iframe: { url: string } | null = resolved.url ? { url: resolved.url } : null;
        const iframeRejected: string | null = resolved.rejected ?? null;

        return Response.json({
          pane_id: paneId,
          stream: !!cap || !!transcript,
          // "live" speaks the protocol both ways; "transcript" is read-only
          // history the client must not offer to reply into as a protocol say.
          source: cap ? "live" : (transcript ? "transcript" : null),
          capability: cap,
          transcript: transcript ? { session: transcript.session } : null,
          // Does this pane draw its own TUI? A pane SAYS so with pane_tui; only
          // presence means anything. Absence is not "draws nothing" — a plain
          // Claude Code pane draws a full TUI and has never set this token — so
          // this may suppress a hint, never enable behaviour that assumes a
          // blank terminal.
          tui: !!tokens.pane_tui,
          iframe, iframeRejected, iframePolicy: IFRAME_POLICY,
          viewRequest: viewRequestOf(tokens),
        });
      }

      // Page backwards through a pane's transcript. `before` is the byte offset
      // the client currently holds (from ready.historyFrom, then from each
      // response), so pages abut exactly with no gap and no duplicate.
      if (url.pathname === "/api/history") {
        const paneId = url.searchParams.get("pane_id");
        const before = Number(url.searchParams.get("before") ?? "0");
        if (!paneId || !Number.isFinite(before) || before < 0) {
          return Response.json({ error: "pane_id and non-negative before required" }, { status: 400 });
        }
        if (before === 0) return Response.json({ frames: [], startOffset: 0, done: true });
        try {
          const sid = sessionIdFor((await call("pane.get", { pane_id: paneId }))?.pane);
          const path = sid ? await findTranscript(sid) : null;
          if (!path) return Response.json({ frames: [], startOffset: 0, done: true });
          return Response.json(await readBefore(path, before));
        } catch {
          return Response.json({ frames: [], startOffset: before, done: false });
        }
      }

      // Attachments. The chat cannot hand an agent bytes — it drives a terminal
      // — but every coding agent reads file paths. So a dropped or pasted file
      // is written to a known directory and its PATH goes into the message.
      if (url.pathname === "/api/upload" && req.method === "POST") {
        try {
          const form = await req.formData();
          const file = form.get("file");
          if (!(file instanceof File)) {
            return Response.json({ error: "file field required" }, { status: 400 });
          }
          if (file.size > UPLOAD_MAX) {
            return Response.json(
              { error: `file too large (max ${Math.floor(UPLOAD_MAX / 1048576)}MB)` }, { status: 413 });
          }
          // Name is attacker-controlled: keep an extension for the agent's
          // benefit, discard everything else about the path.
          const base = (file.name || "upload").split(/[\\/]/).pop() || "upload";
          const safe = base.replace(/[^A-Za-z0-9._-]/g, "_").slice(-64) || "upload";
          const dir = join(UPLOAD_DIR, new Date().toISOString().slice(0, 10));
          await mkdir(dir, { recursive: true });
          const path = join(dir, `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}-${safe}`);
          await writeFile(path, Buffer.from(await file.arrayBuffer()));
          return Response.json({ path, name: safe, size: file.size, type: file.type || null });
        } catch (e) {
          return Response.json(
            { error: e instanceof Error ? e.message : "upload failed" }, { status: 400 });
        }
      }

      // Input arbitration for a shared display. GET reads, POST acts. The owner
      // is taken from the caller's declared side, not inferred: a human clicking
      // "take input" and an agent's driver are different actors on one display.
      // The same lock as a stream, for the CDP gate: one event now and one per
      // change, so taking input back cuts an agent off immediately instead of at
      // the gate's next poll. The ping keeps a quiet stream under Bun's idle cut.
      if (url.pathname === "/api/input-lock/watch" && req.method === "GET") {
        const paneId = url.searchParams.get("pane_id");
        if (!paneId) return Response.json({ error: "pane_id required" }, { status: 400 });
        const scope = paneScope(req);
        if (scope && scope !== paneId) return Response.json({ error: "this token is for another pane" }, { status: 403 });
        try { srv.timeout?.(req, 0); } catch { /* older Bun: the ping still covers it */ }
        const enc = new TextEncoder();
        let off: (() => void) | null = null;
        let ping: ReturnType<typeof setInterval> | null = null;
        const end = () => { off?.(); off = null; if (ping) clearInterval(ping); ping = null; };
        const stream = new ReadableStream({
          start(c) {
            const send = (text: string) => { try { c.enqueue(enc.encode(text)); } catch { end(); } };
            send(`data: ${JSON.stringify(InputLock.status(paneId))}\n\n`);
            off = InputLock.onChange((p, st) => { if (p === paneId) send(`data: ${JSON.stringify(st)}\n\n`); });
            ping = setInterval(() => send(": ping\n\n"), 5000);
            req.signal?.addEventListener("abort", end);
          },
          cancel: end,
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        });
      }

      if (url.pathname === "/api/input-lock") {
        const paneId = url.searchParams.get("pane_id");
        if (!paneId) return Response.json({ error: "pane_id required" }, { status: 400 });
        const scope = paneScope(req);
        if (scope && scope !== paneId) return Response.json({ error: "this token is for another pane" }, { status: 403 });
        if (req.method === "GET") return Response.json(InputLock.status(paneId));
        if (req.method !== "POST") return new Response("method not allowed", { status: 405 });

        const body = await req.json().catch(() => ({} as any));
        // A pane token is the program in the pane, which is the agent's side by
        // definition. It may not act as the user: as "user" it could force the
        // lock away from the person watching, the one thing force exists to stop.
        const owner = scope || body?.owner === "agent" ? "agent" : "user";
        const ttl = Number(body?.ttl_ms ?? 30000);
        const act = String(body?.action ?? "claim");

        if (act === "release") return Response.json({ ok: true, state: InputLock.release(paneId, owner) });
        if (act === "heartbeat") return Response.json({ ok: true, state: InputLock.heartbeat(paneId, owner, ttl) });
        if (act === "claim") {
          // Only a human may force. An agent that could seize the display from
          // the person watching it defeats the point of arbitrating at all.
          const force = owner === "user" && !!body?.force;
          const label = typeof body?.label === "string"
            ? body.label.slice(0, 60)
            : (whoami(req)?.name ?? null);
          const r = InputLock.claim(paneId, owner, label, ttl, force);
          return Response.json(r, { status: r.ok ? 200 : 409 });
        }
        return Response.json({ error: "action must be claim|release|heartbeat" }, { status: 400 });
      }

      // Ephemeral access, for handing the UI to something that must not hold a
      // permanent credential — a public tunnel above all.
      if (url.pathname === "/api/expose-token") {
        const me = whoami(req);
        if (!me?.isAdmin) return Response.json({ error: "admin only" }, { status: 403 });
        if (req.method === "POST") {
          const b = await req.json().catch(() => ({} as any));
          const ttl = Number(b?.ttl_ms ?? 8 * 3600_000);
          const label = typeof b?.label === "string" ? b.label : "tunnel";
          const t = identity.mintEphemeral(label, ttl, b?.pin !== false);
          console.log(`[expose] minted an ephemeral token (${label}), expires ${new Date(t.expires).toISOString()}`);
          return Response.json(t);
        }
        if (req.method === "DELETE") {
          const tok = url.searchParams.get("t") ?? "";
          const gone = identity.revokeEphemeral(tok);
          // Kick before replying, so the link is dead the moment this returns.
          const evicted = gone ? evictRevoked("link revoked") : 0;
          if (gone) console.log("[expose] ephemeral token revoked");
          return Response.json({ revoked: gone, evicted, active: identity.ephemeralCount() });
        }
        return new Response("method not allowed", { status: 405 });
      }

      // Open something in a pane's embedded view. One endpoint for both the
      // human (the toolbar button) and an agent (MCP, later), so there is a
      // single place where policy, gating and teardown live.
      // Is this pane's shared browser up? Read-only: it never takes a slot or
      // starts anything, so a program can ask without causing a browser nobody
      // opened. "running" is the same test the POST's reuse path uses, so a
      // running:true here means a following POST action:"browser" reuses it.
      if (url.pathname === "/api/share" && req.method === "GET") {
        const paneId = url.searchParams.get("pane_id");
        if (!paneId) return Response.json({ error: "pane_id required" }, { status: 400 });
        const scope = paneScope(req);
        if (scope && scope !== paneId) return Response.json({ error: "this token is for another pane" }, { status: 403 });
        const up = await runningBrowser(paneId);
        return Response.json(up
          ? { running: true, display: up.n, cdp_gate_port: 9400 + up.n, cdp_mode: CDP_MODE, iframe_url: up.url }
          : { running: false, cdp_gate_port: null });
      }

      if (url.pathname === "/api/share" && req.method === "POST") {
        const b = await req.json().catch(() => ({} as any));
        const paneId = String(b?.pane_id ?? "");
        const action = String(b?.action ?? "");
        if (!paneId) return Response.json({ error: "pane_id required" }, { status: 400 });
        const scope = paneScope(req);
        if (scope && scope !== paneId) return Response.json({ error: "this token is for another pane" }, { status: 403 });
        if (scope && action.startsWith("brain")) return Response.json({ error: "not with a pane token" }, { status: 403 });

        // Bring a view to the front for whoever watches this pane: its own
        // browser ("pane") or an extra view. Only asks; starts nothing.
        if (action === "view") {
          const target = b?.view == null || b.view === "" ? "" : String(b.view);
          const win = b?.window == null || b.window === "" ? "" : String(b.window);
          const raw = `${target}${win ? `@${win}` : ""}`;
          if (!parseViewRequest(raw, VIEWS.views.map((v) => v.id))) {
            return Response.json({
              error: !raw ? "give view, window, or both"
                : win && !WINDOW_ACTIONS.has(win) ? `window must be max, restore or close`
                : `no view "${target}"`,
              views: ["pane", ...VIEWS.views.map((v) => v.id)],
            }, { status: 404 });
          }
          await call("pane.report_metadata", {
            // Its own source: a source's report replaces that source's tokens,
            // and "herdr-web" holds the pane's iframe_url.
            pane_id: paneId, source: "herdr-web-view",
            tokens: { view_request: `${raw}:${Date.now()}` }, ttl_ms: VIEW_REQUEST_TTL_MS,
          });
          return Response.json({ ok: true, view: target || null, window: win || null, auto_open: AUTO_OPEN });
        }

        const here = dirname(new URL(import.meta.url).pathname);
        const tools = join(here, "..", "..", "tools");
        // shared-browser.sh shells out to the herdr CLI, so it needs a binary
        // path even though this server talks to herdr over its socket.
        const herdrBin = process.env.HERDR_BIN_PATH
          || join(process.env.HOME ?? "", ".local", "bin", "herdr");
        const env = { ...process.env, HERDR_PANE_ID: paneId, HERDR_BIN_PATH: herdrBin };

        if (action === "brain" || action === "brain-stop") {
          const script = join(tools, "shared-browser.sh");
          if (brainStopping) await brainStopping;
          if (action === "brain") {
            const up = brainView !== null && await fetch(`http://127.0.0.1:${BRAIN_WS}/shared.html`,
              { signal: AbortSignal.timeout(1500) }).then((r) => r.ok).catch(() => false);
            if (up) return Response.json({ ok: true, iframe_url: brainView, reused: true });
          }
          // No HERDR_PANE_ID: that is what keeps the script from advertising this display on
          // the pane (it would replace the pane's own "view") and from starting a CDP gate.
          const { HERDR_PANE_ID: _drop, ...rest } = env;
          const brainEnv: Record<string, string | undefined> = { ...rest };
          // The dashboard's brain graph is WebGL. A headless box (llvmpipe, no GPU) cannot give
          // Chrome a context, and the page shows "Memory view temporarily unavailable". Software
          // GL fixes it. "unsafe" swiftshader is acceptable HERE only: this browser can reach
          // nothing but the dashboard, unlike a pane's shared browser.
          brainEnv.HERDR_SHARE_BROWSER_ARGS = [brainEnv.HERDR_SHARE_BROWSER_ARGS,
            "--use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist"]
            .filter(Boolean).join(" ");
          const lockTo = new URL(BRAIN_URL).host;
          const args = action === "brain-stop"
            ? ["--stop", "--display", String(BRAIN_N), "--port", String(BRAIN_WS)]
            : ["--display", String(BRAIN_N), "--port", String(BRAIN_WS),
               "--url", BRAIN_URL, "--lock-to", lockTo];
          const logPath = join(process.env.XDG_RUNTIME_DIR || "/tmp", `herdr-brain-${Date.now()}.log`);
          try {
            const proc = Bun.spawn([script, ...args], {
              env: brainEnv, stdin: "ignore",
              stdout: Bun.file(logPath), stderr: Bun.file(logPath),
            });
            const timedOut = Symbol("timeout");
            const code = await Promise.race([
              proc.exited,
              new Promise((r) => setTimeout(() => r(timedOut), 45_000)),
            ]);
            if (code === timedOut) {
              proc.kill();
              return Response.json({ error: "shared-browser.sh did not finish in 45s" }, { status: 504 });
            }
            let out = "";
            try { out = readFileSync(logPath, "utf8"); } catch { /* nothing written */ }
            try { unlinkSync(logPath); } catch { /* already gone */ }
            if (code !== 0) {
              return Response.json({ error: out.trim().slice(0, 400) || `exit ${code}` }, { status: 500 });
            }
            if (action === "brain-stop") { brainView = null; armBrainIdle(); return Response.json({ ok: true }); }
            const resize = out.match(/shared\.html\?resize=(\w+)/)?.[1] ?? "scale";
            brainView = `/shared/${encodeURIComponent(BRAIN_ID)}/?resize=${resize}`;
            armBrainIdle();  // a start nobody connects to must not run forever either
            return Response.json({ ok: true, iframe_url: brainView });
          } catch (e: any) {
            return Response.json({ error: e?.message ?? "spawn failed" }, { status: 500 });
          }
        }

        if (action === "url") {
          const raw = String(b?.url ?? "").trim();
          if (!raw) return Response.json({ error: "url required" }, { status: 400 });
          // Check the policy BEFORE advertising: a refusal the caller can read
          // beats a token that silently never renders.
          const v = iframeUrlAllowed(raw, IFRAME_POLICY, PORT);
          if (!v.ok) return Response.json({ error: v.reason }, { status: 400 });
          try {
            await advertise(paneId, v.url);
            keepAdvertised(paneId, v.url);
            return Response.json({ ok: true, url: v.url });
          } catch (e: any) {
            return Response.json({ error: e?.message ?? "could not advertise" }, { status: 502 });
          }
        }

        if (action === "stop") stopAdvertising(paneId);

        if (action === "browser" || action === "stop") {
          const script = join(tools, "shared-browser.sh");
          // The display is the pane's SLOT, handed out by the bridge, so two panes
          // never share one. The old hash is only a hint: it lets a display started
          // under that numbering be adopted (start) or found (stop) after an upgrade.
          const legacy = legacySlot(paneId);
          let n: number;
          if (action === "browser") {
            const got = shareSlots.take(paneId, legacy);
            if (got === null) {
              return Response.json({ error: `no free shared-browser slot (${FIRST_SLOT}..${LAST_SLOT} all in use)` },
                                   { status: 503 });
            }
            n = got;
            // Start-or-reuse: a pane whose browser is already up gets it back as
            // it is, rather than restarted under whoever is using it. Asking for a
            // particular start (url, geometry, kiosk) or restart:true still restarts.
            const plain = !b?.url && !b?.geometry && b?.kiosk === undefined && b?.restart !== true;
            if (plain) {
              const up = await runningBrowser(paneId);
              if (up) {
                return Response.json({ ok: true, display: up.n, iframe_url: up.url,
                                       cdp_gate_port: 9400 + up.n, cdp_mode: CDP_MODE, reused: true });
              }
            }
          } else {
            const got = shareSlots.peek(paneId)
              ?? (shareSlots.heldByOther(paneId, legacy) ? null : legacy);
            if (got === null) return Response.json({ ok: true, stopped: false });
            n = got;
          }
          const args = action === "stop"
            // Pass the port on the stop path too. shared-browser.sh no longer
            // needs it to find websockify, but anything else keyed to the port
            // stays correct without having to remember this asymmetry.
            ? ["--stop", "--display", String(n), "--port", String(6900 + n)]
            : ["--display", String(n), "--port", String(6900 + n),
               ...(b?.geometry ? ["--geometry", String(b.geometry)] : []),
               ...(b?.url ? ["--url", String(b.url)] : []),
               // A pane's browser is co-driven: the person needs an address bar and
               // tabs to navigate by hand. Kiosk only when asked (the brain display
               // has its own start path and stays kiosk).
               ...(b?.kiosk === true ? [] : ["--no-kiosk"])];
          // Output goes to a FILE, not a pipe. The script leaves background
          // children running by design, they inherit its stdout, and reading a
          // pipe to EOF therefore waits for a process that never exits — the
          // request hung for the full timeout with the display already up.
          const logPath = join(
            process.env.XDG_RUNTIME_DIR || "/tmp",
            `herdr-share-${n}-${Date.now()}.log`,
          );
          // The gate asks the bridge about the lock with this pane's token, not
          // whatever user token the bridge was started with: it needs this one
          // pane's lock and nothing else.
          const gateEnv = action === "browser"
            ? { ...env, HERDR_WEB_TOKEN: paneTokens.ensure(paneId), HERDR_WEB_URL: process.env.HERDR_WEB_URL || LOCAL_URL,
                HERDR_WEB_CDP_MODE: CDP_MODE }
            : env;
          try {
            const proc = Bun.spawn([script, ...args], {
              env: gateEnv, stdin: "ignore",
              stdout: Bun.file(logPath), stderr: Bun.file(logPath),
            });
            const timedOut = Symbol("timeout");
            const code = await Promise.race([
              proc.exited,
              new Promise((r) => setTimeout(() => r(timedOut), 45_000)),
            ]);
            if (code === timedOut) {
              proc.kill();
              return Response.json({ error: "shared-browser.sh did not finish in 45s" },
                                   { status: 504 });
            }
            let out = "";
            try { out = readFileSync(logPath, "utf8"); } catch { /* nothing written */ }
            try { unlinkSync(logPath); } catch { /* already gone */ }
            if (code !== 0) {
              return Response.json({ error: out.trim().slice(0, 400) || `exit ${code}` },
                                   { status: 500 });
            }
            if (action === "stop") shareSlots.release(paneId);
            // The script advertises the display through pane metadata; read it
            // back rather than reconstructing it, so the caller gets exactly the
            // URL the UI would resolve — proxied onto this origin.
            const view = action === "browser" ? await iframeForPane(paneId) : {};
            return Response.json({
              ok: true, display: n,
              iframe_url: view.url,
              iframe_rejected: view.rejected,
              // The GATE port, never the raw CDP port: handing out 9300+n would
              // let an agent drive the display without holding the input lock.
              cdp_gate_port: action === "browser" ? 9400 + n : undefined,
              cdp_mode: action === "browser" ? CDP_MODE : undefined,
              output: out.trim().slice(0, 600),
            });
          } catch (e: any) {
            return Response.json({ error: e?.message ?? "spawn failed" }, { status: 500 });
          }
        }

        return Response.json({ error: "action must be url|browser|stop|brain|brain-stop" }, { status: 400 });
      }

      if (url.pathname === "/api/presence") {
        return Response.json({ presence: presenceSnapshot() });
      }

      if (url.pathname === "/api/fleet") {
        // Serve the resident snapshot; force a refresh only if asked.
        if (url.searchParams.get("refresh") === "1") {
          try { await refreshFleet(); } catch {}
        }
        return Response.json({ fleet: getFleet(), at: new Date().toISOString() });
      }

      // Answer a blocked agent without attaching a terminal.
      if (url.pathname === "/api/reply" && req.method === "POST") {
        let body: any;
        try { body = await req.json(); } catch {
          return Response.json({ error: "invalid JSON body" }, { status: 400 });
        }
        const { pane_id, text, submit } = body ?? {};
        if (typeof pane_id !== "string" || typeof text !== "string" || !text.length) {
          return Response.json({ error: "pane_id and non-empty text required" }, { status: 400 });
        }
        try {
          await call("pane.send_text", { pane_id, text });
          if (submit !== false) await call("pane.send_keys", { pane_id, keys: ["enter"] });
          setTimeout(() => { refreshFleet().catch(() => {}); }, 400);
          return Response.json({ ok: true });
        } catch (err: any) {
          return Response.json({ error: err.message }, { status: 502 });
        }
      }

      // On-demand screen context for any pane (triage preview / refresh).
      if (url.pathname === "/api/context") {
        const paneId = url.searchParams.get("pane_id");
        const lines = Math.min(200, Math.max(5, Number(url.searchParams.get("lines")) || 40));
        if (!paneId) return Response.json({ error: "pane_id required" }, { status: 400 });
        try {
          const res = await call("pane.read", {
            pane_id: paneId, source: "visible", format: "text", lines, strip_ansi: true,
          });
          const text = String(res?.read?.text ?? "");
          return Response.json({
            pane_id: paneId,
            lines: text.split("\n").map((l: string) => l.replace(/\s+$/, ""))
                       .filter((l: string) => l.trim().length > 0),
          });
        } catch (err: any) {
          return Response.json({ error: err.message }, { status: 502 });
        }
      }

      if (url.pathname === "/api/state") {
        try {
          const [workspaces, panes, agents] = await Promise.all([
            call("workspace.list"),
            call("pane.list"),
            call("agent.list"),
          ]);
          return Response.json({
            workspaces: workspaces.workspaces ?? [],
            panes: panes.panes ?? [],
            agents: agents.agents ?? [],
            at: new Date().toISOString(),
          });
        } catch (err: any) {
          return Response.json({ error: err.message }, { status: 502 });
        }
      }

      if (url.pathname === "/api/rpc" && req.method === "POST") {
        let body: any;
        try {
          body = await req.json();
        } catch {
          return Response.json({ error: "invalid JSON body" }, { status: 400 });
        }
        const { method, params } = body ?? {};
        if (typeof method !== "string") {
          return Response.json({ error: "method required" }, { status: 400 });
        }
        if (!methodAllowed(method)) {
          return Response.json({ error: `method not allowed: ${method}` }, { status: 403 });
        }
        if (ADMIN_ONLY.has(method) && !whoami(req)!.isAdmin) {
          return Response.json(
            { error: `${method} is admin only`, adminOnly: true }, { status: 403 });
        }
        if (NO_GUESTS.has(method) && whoami(req)!.guest) {
          return Response.json({ error: `guests cannot use ${method}` }, { status: 403 });
        }
        try {
          const res = await rpc(method, params ?? {});
          if (isErr(res)) return Response.json({ error: res.error }, { status: 400 });
          return Response.json({ result: res.result });
        } catch (err: any) {
          return Response.json({ error: err.message }, { status: 502 });
        }
      }

      return Response.json({ error: "not found" }, { status: 404 });
    }

    // --- Static frontend ----------------------------------------------------
    let path = url.pathname === "/" ? "/index.html" : url.pathname;
    const safe = normalize(path).replace(/^(\.\.[/\\])+/, "");
    const file = join(WEB_ROOT, safe);
    if (!file.startsWith(WEB_ROOT) || !existsSync(file)) {
      return new Response("not found", { status: 404 });
    }
    const body = readFileSync(file);
    // Validators, not lifetimes. With neither, a CDN in front of this is free to
    // pin a stale client indefinitely — and even without one, a browser holds
    // the old app.js across a server restart, which looks exactly like a change
    // that did not take. `no-cache` means revalidate every time, not "do not
    // store": the ETag then makes that revalidation a 304 rather than a refetch.
    const etag = `W/"${createHash("sha1").update(body).digest("base64url").slice(0, 27)}"`;
    if (req.headers.get("if-none-match") === etag) {
      return new Response(null, { status: 304, headers: { etag, "cache-control": "no-cache" } });
    }
    return new Response(body, {
      headers: {
        "content-type": MIME[extname(file)] || "application/octet-stream",
        "cache-control": "no-cache",
        etag,
      },
    });
  }


console.log(`
  herdr-web bridge
  ----------------
  url     http://${HOST}:${server.port}/?token=${TOKEN}
  socket  ${socketPath()}
  users   ${identity.describe()}
  launch  ${DEFAULT_LAUNCH_CMD || "(none — new sessions open a shell)"}
  agent   ${AGENT_NAME || "(unbranded)"}
  iframes ${IFRAME_POLICY}${IFRAME_POLICY === "off" ? " (set HERDR_WEB_IFRAMES=loopback to enable)" : ""}
  bound   ${HOST} only (never 0.0.0.0)

  Set HERDR_WEB_TOKEN to pin the token, HERDR_WEB_PORT to change the port.
`);
