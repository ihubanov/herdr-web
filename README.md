# herdr-web

Local web UI for [herdr](https://herdr.dev), built on its socket API.

herdr is terminal-only and opens no network port. This adds a loopback bridge
(`127.0.0.1` + token) and a browser client that talks to the herdr server over
its Unix socket.

## Multi-user

Set named users (a comma-separated list of name:token pairs):

```bash
bun run gen-tokens alice bob     # writes .env.local (0600, gitignored)
./start.sh                         # prints each person's URL
```

Accounts are for **humans only** — the agent answering in a pane is not a user.

Each person gets `http://127.0.0.1:7878/?token=<their token>`. `HERDR_WEB_TOKEN`
keeps working alongside as an unnamed admin.

Open a pane and everyone connected to it sees each other in the roster and can
message the agent from the composer. **Attribution is applied server-side from
the authenticated token** — a client cannot claim to be someone else by putting
an `author` in the request body.

Messages are queued per pane and delivered one at a time, only when the agent
can actually receive them (see `docs/PROTOCOL.md` §7 for why that is not
trivial).

### Admin

`HERDR_WEB_TOKEN` is the admin account. It is attributed in chat like anyone
else (`admin: …`) — an anonymous voice in a shared conversation is confusing,
not a privilege. What it actually gets is a moderation surface; everyone else
receives `403`:

| Endpoint | Effect |
|---|---|
| `GET /api/admin/overview` | live connections, presence, queue depths |
| `POST /api/admin/release-control` | force-drop whoever holds a pane's terminal |
| `POST /api/admin/clear-queue` | drop messages jammed behind a busy agent |
| `POST /api/admin/disconnect` | kick a user's live connections |

## Install as a herdr plugin

```bash
herdr plugin link /path/to/herdr-web      # local development
herdr plugin pane open --plugin herdr-web --entrypoint server
herdr plugin action invoke herdr-web.url  # print everyone's URL
```

The server runs as a **pane**, not a startup hook: herdr supervises pane
processes, shows their output, and restores the pane with the session. herdr's
own docs describe startup hooks as one-shot initialisation rather than
supervised daemons, and a hook that forked a server would leave it unsupervised
— the exact orphan pattern this project had to debug elsewhere.

Config lives in `HERDR_PLUGIN_CONFIG_DIR`, not the plugin root, because a
GitHub-installed root is a managed checkout that reinstall replaces. An admin
token is minted on first run, so the plugin works with no setup.

```bash
herdr plugin action invoke herdr-web.rotate-tokens -- alice bob
```

Mints fresh tokens for the named users. Every outstanding URL stops working,
which makes this the revoke path as well as the setup path.

## Run standalone



```bash
bun install
bun start
```

Prints a URL with a one-time token. Set `HERDR_WEB_TOKEN` to pin it and
`HERDR_WEB_PORT` (default 7878) to change the port.

Requires a running herdr server (`herdr status` should show it live).

## What it does

Layout mirrors the TUI: **collapsible spaces/agents on the left, terminal as the
main window.**

- **Sidebar** — workspaces as collapsible groups, agents with live status dots
  and time-in-state. **Drag the divider to resize** (double-click to reset);
  width is a percentage of the viewport with pixel guardrails, and both the
  width and the per-space collapse state persist. `b` hides it entirely.
- **Terminal** — the main surface. Read-only by default, explicit *take control*.
- **Fleet view** (`g`) — every pane as a card: agent, repo, branch, path, and how
  long it has been in its current state. Shown before you pick an agent.
- **Blocked-first triage** — cards group and sort by who needs a human, longest
  wait first. Filter pills and free-text search.
- **Inline reply** — answer a blocked agent from its card without attaching.
- **Terminal drawer** — click any card for a live xterm view. Read-only by
  default; explicit *take control* when you want to type.
- **Context preview** — blocked cards show the tail of the agent's screen, so you
  can see what it is asking without attaching.
- **Triage mode** (`t`) — blocked-only view, keyboard driven.
- **Presets** — yes / continue / no / explain, bound to `1`–`4`.
- **Alerting** — sound + desktop notification on blocked; clicking the toast
  jumps to that card.
- **Live** — pushes over a websocket; no polling in the browser.

The browser tab title tracks state: `(2) alice · api-refactor` —
blocked count, who you are signed in as, and what the tab is showing. Blocked
count leads because tabs truncate from the right.

### Managing spaces and sessions

`+▣` in the sidebar header creates a space; `+` on a space header creates a
session in it; `✎` renames. Keyboard: `n` new session, `N` new space.

**Creating is open to everyone; closing a session is open to every signed-in
user.** Any named user (and the admin) can close a session (`pane.close`,
`tab.close`); tunnel guests on an ephemeral token cannot. Closing a whole
space or removing a worktree (`workspace.close`, `worktree.remove`) takes other
people's sessions with it, so those still require the admin token. Anyone who
cannot do an action does not see its `✕` button, and the API returns 403 if
called directly (`adminOnly: true` for the admin-only ones).

### One input: the terminal

There is no composer. You type in the terminal and **the bridge** injects your
name at the start of each line, so the agent receives `bob: do the thing` and
every other viewer sees who said it.

Attribution is applied server-side, at **submit** time. On Enter the bridge
jumps to the start of the line, inserts `<user>: `, jumps back to the end, and
only then submits — so you never see the prefix sitting in your input and cannot
backspace it away, while the agent still receives an attributed line. The prefix
comes from the authenticated identity on that connection, so a client cannot
type as someone else.

A `typing as <you>` badge sits in the control bar. It is deliberately not in or
beside the terminal: anything there costs columns, and the terminal is the
product.

**Per-message badges are not possible in this view.** Once submitted, `bob: ` is
ordinary text in the agent's own rendering — the bridge receives a grid of
characters, not a list of messages, so it cannot attach a badge to one. That is
what the chat view below is for.

### Cleaning up worktrees

herdr makes a git worktree per pane or space and never removes it when the
pane closes, so on a busy host they pile up. herdr-web sweeps the repos its
panes are in and removes worktrees whose work is already in main:

- only the checkout directory goes; branches are never deleted;
- `git worktree remove` without `--force`, so git refuses any worktree with
  modified or untracked files;
- only a worktree whose HEAD is merged into main, or whose branch was
  squash-merged (merging it into main changes nothing);
- kept regardless: the main checkout, locked worktrees, `*-main-ro` mirrors,
  a worktree with a `.herdr-keep` file in its root, one a process or pane is
  in, one touched in the last day, and one owned by another user (the bridge
  can only see its own user's processes, so it cannot tell whether someone
  else's worktree is in use).

It starts in dry-run: every sweep logs `[worktree-gc] would-remove …` and
changes nothing until you turn it on.

```bash
HERDR_WEB_WORKTREE_GC=dry-run | on | off    # default: dry-run (log only)
HERDR_WEB_WORKTREE_GC_HOURS=6               # how often it sweeps
HERDR_WEB_WORKTREE_GC_MIN_IDLE_HOURS=24     # untouched for at least this long
```

## Conformance

`tools/handshake.ts` points this repo's client at another party's
implementation of the protocol and reports per spec item — discovery, socket
hygiene, `ready` as high-water, replay ordering, `say` attribution, concurrent
subscribers, `from_seq` honouring, HITL and interrupt.

```bash
bun tools/handshake.ts <pane_id>       # discovery via pane.get
bun tools/handshake.ts --sock <path>   # direct, skips discovery
```

`tools/mock-agent.ts` is the reference implementation it is validated against.

## Embedded views (off by default)

### Who sent a message: attribution

On the protocol path (`herdr-agent-stream/1`) the author is already a field —
`{"type":"say","author":"alice","text":"…"}` — and the message is untouched.

On the keystroke path there is no out-of-band channel: the pane receives typed
characters and nothing else. So the author has to live in the line, and the only
question is whether it corrupts the message. An agent chooses by advertising a
pane token, the same way it advertises a stream socket or an embedded view:

```
herdr pane report-metadata <pane> --source <you> --token attr_fmt=json1 --ttl-ms 600000
```

| advertised   | what the pane receives                              |
|--------------|-----------------------------------------------------|
| `attr_fmt=json1` | `{"herdr":1,"author":"alice","text":"the message"}` |
| nothing      | `alice: the message` (legacy prefix)                  |
| `attr_fmt=none`  | `the message`                                    |

`json1` is opt-in for a reason: an agent that does not understand the envelope
would read JSON where a sentence should be. The legacy prefix is readable by
anything, but it *mangles* the message — the agent cannot separate attribution
from content, and anything parsing its own input sees a corrupted first line.

`HERDR_WEB_ATTRIBUTION` overrides the whole negotiation: `auto` (default),
`json`, `prefix`, `none`.

### Putting it on the internet: `tools/expose.sh`

```
tools/expose.sh [--ttl-hours N] [--label TEXT]
```

A Cloudflare Quick Tunnel: a random `*.trycloudflare.com` hostname, no account,
no API token, no DNS of your own. Ctrl-C ends it.

**Understand what this grants.** herdr-web drives your terminal panes, so anyone
who reaches it with a valid token can type into your shells — remote code
execution on that machine, as you. The token is in the URL, so *the URL is the
credential*: a screenshot or a pasted link is enough to hand it over.

Two things shrink the blast radius, and neither removes it. The tunnel gets an
**ephemeral** token, not your admin one — it expires on its own and is revoked
when the script exits, so the link dies with it. And that token is not admin, so
a guest cannot close panes, disconnect viewers or remove worktrees.

`cloudflared` is a Go binary and must be installed; there is no Python or JS
package that replaces it (the PyPI wrapper downloads the same binary).

### Showing something to the user: `tools/herdr-share.sh`

From inside a herdr pane an agent can put a page on the user's screen:

```
tools/herdr-share.sh url http://127.0.0.1:5173     # something you already serve
tools/herdr-share.sh browser                       # a browser you BOTH can drive
tools/herdr-share.sh status
tools/herdr-share.sh stop
```

`url` is for a page you are already serving. `browser` is for driving a GUI the
user can also touch: it runs on a virtual display served over noVNC, with input
arbitration so the two of you cannot fight over the pointer.

**A browser on the user's real desktop cannot be shown here.** There is no
surface to stream, so a launcher that opens a normal window on `$DISPLAY` will
never appear in the embedded view. That is the usual reason nothing happens.

The command reports refusals rather than failing silently — a non-loopback URL
under the default policy exits non-zero saying so.

### Is anyone watching? `GET /api/viewing?pane_id=<id>`

```json
{"pane_id": "w3:p4", "viewing": true}
```

The one unauthenticated endpoint. A tool running in a pane needs to know whether
a window it opens on the physical desktop is visible to the person watching, and
making it read an admin token to find that out would be a far worse trade. It
answers a single boolean about a pane the caller already names — no viewer
names, no other panes, nothing about their contents.

Treat a connection failure as *unknown*, never as "nobody is watching": failing
the other way hides the warning exactly when the bridge is down. And note it
means *someone is attached in herdr-web*, not *the user cannot see the desktop* —
they may be sitting at the machine with both in front of them.

An agent can advertise a URL as an `iframe_url` pane token — the same discovery
path as the agent stream — and herdr-web will show it as a view.

```bash
HERDR_WEB_IFRAMES=off | loopback | on      # default: off
HERDR_WEB_COOKIE_AUTH=1                    # default on: POST /login or a ?token= page visit sets an HttpOnly cookie and the URL is scrubbed; GET /logout clears it
HERDR_SHARE_BROWSER_ARGS="--no-sandbox --disable-dev-shm-usage"  # extra flags for the shared browser (needed inside Docker; unset on a desktop)
HERDR_WEB_RESUME=1                         # "+" offers existing conversations; launches with HERDR_UI_RESUME=<id> prepended to the locked command
HERDR_WEB_SESSIONS_URL=http://127.0.0.1:8787/v1/beast/sessions   # where that list comes from (default); token: HERDR_WEB_SESSIONS_TOKEN or BEAST_SERVER_TOKEN, server-held
```

With `HERDR_WEB_RESUME=1`, a host that embeds herdr-web can do the same without
the dialog: `GET /api/sessions` lists conversations (`open_in` is the pane
holding one, or `null` when it is closed), and `POST /api/resume` with
`{"session_id", "workspace_id", "cwd"?, "label"?, "skip_permissions"?}` reopens
one in a new tab and answers `{"pane_id", "tab_id", "session_id"}`. It needs
`HERDR_WEB_DEFAULT_LAUNCH_CMD`, and refuses (409) a conversation a pane already holds.

**Off by default on purpose.** An iframe puts agent-controlled content inside the
page holding your token, so a prompt-injected agent could render a convincing
fake prompt inside a UI you trust. This is a switch on an attack surface, not a
preference. `loopback` accepts only 127.0.0.1/localhost, and every policy refuses
herdr-web's own origin — framing ourselves would let the frame drop its sandbox
and read the token.

The three values are `off`, `loopback` and `on`. **Anything else silently means
`off`** — `any`, `true` or a stray quote disables the feature with no error
anywhere, which is easy to hit if you inferred the value from the source. The
startup banner prints the effective policy; that is the quickest check that the
env file is being read at all.

### Shared browser

`tools/shared-browser.sh` is the case this exists for: it brings up Xvfb +
x11vnc + websockify + noVNC and advertises the URL.

```bash
tools/shared-browser.sh --display 99 --port 6099
tools/shared-browser.sh --stop --display 99
```

You drive it through noVNC; the agent drives the **same X display** through
Appium/WebDriver. The shared surface is the display, not the iframe — which is
why both sides genuinely see and act on one GUI, something a plain iframe cannot
give you (the agent has no eyes in your browser).

Both listeners bind loopback only. Traps worth knowing, each of which cost a
debugging session here: x11vnc exits with "Wayland display server detected"
unless `WAYLAND_DISPLAY` is cleared, even when the target is a plain X11 Xvfb;
both x11vnc and websockify bind every interface unless told otherwise, which
would put a live desktop on the network; and **Chrome needs `XDG_SESSION_TYPE`
cleared as well as `WAYLAND_DISPLAY`** — with it set, ozone auto-detect ignores
`DISPLAY` entirely and the window opens on the user's real desktop while the
virtual display stays black.

The display cannot be resized at all once running — not by the client, and not
by an agent over CDP, where a resize reports success and changes nothing. Xvfb
fixes its RANDR maximum at the size it started with. The script probes for that and tells the viewer to scale
instead, which is why the default geometry is a generous 1600x1000 — most window
sizes then scale *down*, and stay sharp.

Don't start it directly from application code. `POST /api/share` is the one code
path the window button, `herdr-share.sh` and the MCP tools all go through; it
picks the display number, and three callers each picking their own is how one
pane ended up with two displays that could not stop each other. Each pane gets
its own display slot (`:50`–`:89`, gate port `9400+n`), handed out by the bridge and
kept in `$XDG_RUNTIME_DIR/herdr-share-slots.json`; a pane that has closed has its
display stopped and its slot freed within about two minutes.

**From a program in the pane.** Each pane gets its own token, good only for that
pane's `/api/share`, `/api/input-lock` and `/api/input-lock/watch`. It is in a file,
never on a command line:

```
$XDG_RUNTIME_DIR/herdr-web/panes/<encodeURIComponent($HERDR_PANE_ID)>.json   (0600, dir 0700)
{"pane_id": "w1:p3", "token": "hwp_…", "url": "http://127.0.0.1:7878"}
```

Send it as `X-Herdr-Token: <token>`. Then
`POST <url>/api/share {"pane_id": "<pane>", "action": "browser"}` starts the pane's
browser, or returns the running one as-is (`"reused": true`) when called with no
`url`/`geometry`/`kiosk` and no `"restart": true`. The reply carries
`cdp_gate_port` and `cdp_mode`; drive `127.0.0.1:<cdp_gate_port>` (in `exclusive`
mode, only while holding the input lock).
`GET <url>/api/share?pane_id=<pane>` only looks: `{"running": true, "display", "cdp_gate_port",
"iframe_url"}` when the pane's browser is up, else `{"running": false, "cdp_gate_port": null}`.
It never takes a slot or starts a browser, so a program can check whether the user
has one open before deciding to use it.
With a pane token the lock is always taken as `"agent"`, and a token used for
another pane gets 403. The file goes away when the pane does. On a host where every
pane runs as one user this keeps panes from reaching each other by accident or
through the API; it does not stop a program that reads another pane's file.

### Extra views beside "View"

A host can add its own buttons next to **view**, each showing something else in
the same frame — an emulator, a second desktop, a dashboard. Off unless
configured: with no file the UI is exactly as before.

```bash
HERDR_WEB_VIEWS=/path/to/views.json
```

```json
[
  { "id": "android", "label": "Android", "vnc": "127.0.0.1:5987" },
  { "id": "docs", "label": "Docs", "icon": "📄", "url": "http://127.0.0.1:8080/" }
]
```

or `{"views": [...], "reserve": [87]}`. Each entry has an `id` (lowercase letters,
digits, dashes), a `label`, an optional `icon`, and exactly one of:

- **`vnc`: `host:port`** of a plain VNC server. herdr-web serves its own noVNC
  viewer and relays to that port, behind the same sign-in as the pane displays,
  so nothing else (no websockify) is needed in front of it. It needs noVNC's
  files on the host (`/usr/share/novnc`, or `NOVNC_ROOT`). Whoever opens the view
  has input: there is no input lock on it. Optional `"resize"`: `scale` (default)
  fits the picture to the window, `remote` asks the server to resize its screen
  to the window, `none` shows it 1:1. With `scale` or `none` the window takes
  the remote screen's shape, as large as fits and never past its real size. If
  the port does not answer, the
  button says "not reachable". `GET /api/views/status?id=<id>` probes one view;
  without `id` it lists every view with `reachable`.
- **`url`**: a page loaded in the frame, under the `HERDR_WEB_IFRAMES` policy below
  (off by default, so a url view needs at least `loopback`). A refused one shows
  as a disabled button saying why.

herdr-web only connects: it does not start, stop or own what is behind a view,
so a view is the same for every pane and survives panes closing and the bridge
restarting. Running the thing behind the port is up to whoever configured it.

A display number a view uses is kept out of the pane browsers' slots (50–89): a
`vnc` port on loopback 5900+N reserves N, and `reserve` lists any others. The
file is read when the bridge starts; problems with it are logged as `[views]`.

### Opening by itself

When an agent starts offering a view on a pane (the shared browser coming up,
`show_url`, Squire's shared session), the window **opens by itself** for whoever
is watching that pane. A user who closed a view is not shown the same URL again
until the agent offers a different one or asks for it. Nobody is switched to
another pane: a user on a different pane sees nothing. `HERDR_WEB_AUTO_OPEN=0`
goes back to waiting for a click on **view**.

An agent can also drive the window, with the pane token `view_request`:
`[target][@window][:anything]`. The target is `pane` (its own view) or an extra
view's id, and can be left out to act on whatever is open; the window action is
`max`, `restore` or `close` (close hides the window and stops nothing). So
`android`, `pane@max`, `@restore`, `@close`. Each new value is acted on once, so
add `:<anything>` to ask again:

```bash
herdr pane report-metadata "$HERDR_PANE_ID" --source my-agent \
  --token "view_request=android:$(date +%s)" --ttl-ms 60000
```

The MCP tools `show_view`, `maximize_view`, `restore_view` and `hide_view` below
do the same. Anything not understood is ignored. herdr-web looks every 5s, so a
request replaces one it has not seen yet: open and maximise in one value
(`android@max`), not two.

**Input in co-drive mode.** Whoever opens the view simply has input: the agent
is never blocked by it, so there is no **take input** / **release** to click,
and the bar shows "agent driving too" while the agent holds the lock.
`HERDR_WEB_AUTO_INPUT=0` brings the buttons back; exclusive mode always has them. The
window remembers its size and place separately for the pane's view and for each
extra view, so a phone-shaped view does not reshape the browser.

### For agents: `tools/mcp-server.ts`

The same thing as MCP tools, so a model reads the rules *before* it acts rather
than after it has tried something that cannot work:

```bash
claude mcp add herdr-view -- bun /path/to/herdr-web/tools/mcp-server.ts
```

or in `.mcp.json`:

```json
{ "mcpServers": { "herdr-view": {
    "command": "bun", "args": ["/path/to/herdr-web/tools/mcp-server.ts"] } } }
```

| tool | what it does |
| --- | --- |
| `show_url` | put a page you are already serving in the user's window |
| `open_shared_browser` | start the shared browser and show it; returns the **gate** address |
| `take_input` / `release_input` | the input lock: shown to the user, and enforced by the CDP gate in exclusive mode |
| `show_view` | bring this pane's view, or an extra view by id, to the front (optionally maximised) |
| `maximize_view` / `restore_view` / `hide_view` | maximise, restore or hide the view window |
| `view_status` | what is being shown, and who holds input |
| `close_view` | stop showing, and shut the display down |

An advertisement **stays up until it is replaced or closed**. The pane token
carries a 5-minute TTL so a crashed session's view expires by itself, and the
bridge renews it for as long as the pane exists. That distinction matters to the
caller: a TTL is a safety property of the mechanism, but an unrenewed one is a
deadline nobody told them about — "here is the report I built for you", then it
vanishes five minutes later and the button looks broken. Renewal stops when the
pane goes away, or when something else takes the slot.

It needs `HERDR_PANE_ID` to know which pane it is acting on — herdr sets that in
every pane it spawns — and reads the port and token from herdr-web's own plugin
config. Tools that fail return the reason **as the tool result**, not as a
protocol error, so the model can read "only loopback URLs allowed" and adapt
instead of seeing a broken tool.

`open_shared_browser` hands back the CDP **gate** port, never the browser's own
debugging port. What the gate does with the input lock depends on the mode:

```bash
HERDR_WEB_CDP_MODE=co-drive | exclusive    # default: co-drive
```

- **co-drive** (default): the agent works beside the user. The lock still shows
  who is driving, in the UI and the API, but it blocks no one. The user taking
  input does not cut the agent off, and the agent can connect without holding
  it. An agent such as Squire watches what the user does and works in parallel.
- **exclusive**: an agent that does not hold the lock cannot connect at all, and
  its open connections are dropped the moment the user takes input.

A gate keeps the mode it was started with, so a change applies to browsers
started after it (`"restart": true`, or close and reopen).

The gate answers a refused connection with **HTTP 423 Locked** and a JSON body
naming the reason (`unheld` in exclusive mode; `unauthorized` or `unreachable` in
either, since a gate that cannot check its token must not leave the debugging
port open) — a diagnosable refusal rather than a reset the driver would report as
"Chrome is not running". It re-reads the lock on every new connection, in both
directions, so claim then connect needs no wait, and a release is honoured
immediately rather than up to a poll interval later.

## Chat view

For agents that implement [`herdr-agent-stream/1`](docs/PROTOCOL.md), a **chat
view** button appears in the control bar. It renders the session as a
conversation instead of a terminal:

- rendered to sit beside the terminal, not as a chat app: monospace, tight
  leading, and the agent's own glyphs — `●` opens a turn, `✳` marks reasoning,
  `⎿` attaches a result to the call that produced it
- the speaker badge appears only when the speaker **changes**; an agent turn is
  often a dozen frames and stamping each one was pure noise
- a tool call shows the command, not the envelope: `Bash ls -la /srv` rather
  than `Bash({"command":"ls -la /srv","description":…})`
- long output is clamped with a fade; click to expand
- permission prompts get allow/deny buttons; `AskUserQuestion` gets its options
  as buttons, and resolution dismisses the prompt for every viewer
- a composer at the bottom, because there is no terminal to type into

The capability is probed with a single `pane.get` when you open a pane
(`pane.list` does not carry metadata tokens, so sweeping every pane on every
refresh would cost N extra round trips). Panes without it simply do not show the
button.

### Telling herdr-web which conversation a pane is writing

A pane names its conversation with a metadata token, and herdr-web prefers that
over herdr's own `agent_session` detection — a statement from the process beats
an inference about it:

```bash
herdr pane report-metadata "$HERDR_PANE_ID" --source launcher \
  --token "pane_session=<session-id>" --ttl-ms 300000   # refresh it; the TTL is real
```

`stream_session` does the same job for a pane that speaks the stream protocol.
(It is `pane_session` rather than `session` because herdr's own vocabulary uses
"session" for something else.)
Either is enough; a launcher that knows the id before it execs should say so
rather than leaving herdr to work it out from the screen afterwards. Without
one, `agent_session` is used, which is correct whenever herdr's detection is.

### A blank terminal is not a bug — do not "fix" it

**This is about stream-transport panes only.** The same agent can be run as an
interactive TUI instead, and then its terminal is a real REPL and everything
below stops applying — the two shapes coexist, so check which one you are
looking at before concluding anything. What follows is about a pane running the
stream transport.

An agent driven over the stream protocol need not draw a TUI, and the
`--print --output-format stream-json` transport draws **none**. Its terminal
shows a launch banner and then nothing, for the life of the pane. That looks
broken and is not: the conversation lives in the chat view, and herdr-web says
so — the chat button is marked and the status line points at it.

**Having no screen to read is the property everything else depends on.** It is
why such an agent reports its own state instead of being observed:

| what | why it is self-reported |
| --- | --- |
| `agent_status` | herdr reads a TUI to tell working from idle; with none it stays `unknown` forever |
| `agent` name | herdr's screen detector matches the Claude Code TUI, so an interactive claude-local is indistinguishable from `claude` |
| `stream_session` | which conversation the pane is appending to — a statement, where `agent_session` is an inference about a process |
| `historyFrom` | the transcript offset at resume, which only the resuming process knows |

Drawing *something* into that terminal to make it look alive would break the
premise: the moment there is a screen to scrape, screen detection starts
competing with the agent's own reports, and the one that is merely *plausible*
can win. The blank terminal is the cost of message-level rendering that does not
depend on parsing pixels. Leave it blank; the fix for "it looks empty" is to say
where the conversation is, which is what the hint does.

Typing also claims control implicitly. A terminal has exactly one writer (herdr
enforces it), so requiring a click first was ceremony; the first keystroke takes
control and the status line says so.

When the agent is blocked, its question and the preset replies appear **above**
the terminal, next to the thing you are answering. A thin strip below shows who
else is watching and any queued messages.

### Naming the agent

```bash
HERDR_WEB_AGENT_NAME=Alice
```

Brands the header and adds the agent to the roster as `Alice(AI)`, so a shared
transcript reads as a conversation between named parties rather than `alice: …`
followed by an anonymous reply. The `(AI)` marker is not optional: in a roster of
names, `bob Alice` gives no clue which participant is a person.

Purely presentational — the agent's own output is its to render, and the bridge
does not rewrite it.

### Scrolling

There is no client-side scrollback — the stream carries the pane's *current*
rendered viewport, not its history, so scrolling happens server-side and
**requires control mode**. In read-only the wheel reports
`take control to scroll` rather than silently doing nothing.

Two cases behave differently, by nature rather than by choice:

| Pane | herdr scrollback | Scrolled by |
|---|---|---|
| shell-like | yes (`scroll.max_offset_from_bottom > 0`) | `terminal.scroll` |
| alt-screen agent (Claude Code &c) | none — always `0` | the app itself, via mouse input |

For alt-screen agents the wheel is forwarded to the application as mouse input
by xterm, so its own scrolling works; herdr has no scrollback to move.

### Shortcuts

`b` sidebar · `g` fleet ⇄ terminal · `t` triage · `j`/`k` move · `↵` open ·
`r` reply · `1`–`4` preset · `/` filter · `s` sound · `?` help · `esc` dismiss

## Layout

```
src/server/herdr-socket.ts    NDJSON client for ~/.config/herdr/herdr.sock
src/server/fleet.ts           resident fleet tracker + time-in-state
src/server/terminal-bridge.ts wraps `herdr terminal session observe|control`
src/server/bridge.ts          Bun HTTP + WebSocket, loopback + token + allow-list
src/web/                      xterm.js frontend
docs/API-NOTES.md             socket API recon (91 methods, 27 events, shapes)
docs/PLAN.md                  architecture, roadmap, open decisions
```

## Security

Anyone who reaches this port can drive every agent in your session. It binds
loopback only and requires a token; do not expose it directly — use an SSH
tunnel or Tailscale. The RPC proxy is allow-listed by method, and destructive
methods (`server.stop`, `pane.close`, ...) are denied.

## Relationship to herdr

Independent project. herdr-web is a client of herdr's documented socket API and
vendors no herdr code; it is not affiliated with the herdr project.
