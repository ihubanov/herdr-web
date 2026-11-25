// Tests for embed mode's URL parsing and pane pick (src/web/embed.js). Outside
// src/web/ for the same reason as pane-poll.test.ts: that directory is served.
import { describe, expect, test } from "bun:test";
import {
  EMBED_MSG, SANDBOX_FOREIGN, SANDBOX_SHARED, frameSandbox, isSharedPath,
  pickEmbedPane, readEmbed, readEmbedMessage,
} from "../src/web/embed.js";

describe("readEmbed", () => {
  test("off when absent", () => {
    expect(readEmbed("?token=x")).toEqual({ embed: false, pane: null, brain: false, view: null, controls: true });
  });
  test("on for 1, true and a bare flag", () => {
    for (const s of ["?embed=1", "?embed=true", "?embed", "embed=1"]) expect(readEmbed(s).embed).toBe(true);
  });
  test("embed=0 does not strip the chrome", () => {
    expect(readEmbed("?embed=0").embed).toBe(false);
  });
  test("reads pane and brain in embed mode", () => {
    expect(readEmbed("?embed=1&pane=w5:p2&brain=1"))
      .toEqual({ embed: true, pane: "w5:p2", brain: true, view: null, controls: true });
  });
  test("ignores pane and brain outside embed mode", () => {
    expect(readEmbed("?pane=w5:p2&brain=1")).toEqual({ embed: false, pane: null, brain: false, view: null, controls: true });
  });
  test("empty pane is no pane", () => {
    expect(readEmbed("?embed=1&pane=").pane).toBe(null);
  });
  test("view takes chat or terminal, nothing else", () => {
    expect(readEmbed("?embed=1&view=chat").view).toBe("chat");
    expect(readEmbed("?embed=1&view=terminal").view).toBe("terminal");
    expect(readEmbed("?embed=1&view=fleet").view).toBe(null);
    expect(readEmbed("?embed=1").view).toBe(null);
  });
  test("controls are shown unless turned off", () => {
    expect(readEmbed("?embed=1").controls).toBe(true);
    expect(readEmbed("?embed=1&controls=1").controls).toBe(true);
    expect(readEmbed("?embed=1&controls=0").controls).toBe(false);
    expect(readEmbed("?embed=1&controls=false").controls).toBe(false);
  });
  test("view and controls mean nothing outside embed mode", () => {
    expect(readEmbed("?view=chat&controls=0")).toEqual({ embed: false, pane: null, brain: false, view: null, controls: true });
  });
});

describe("pickEmbedPane", () => {
  const fleet = [{ pane_id: "w1:p1" }, { pane_id: "w5:p2" }];
  test("returns the requested pane", () => {
    expect(pickEmbedPane("w5:p2", fleet, false)).toBe(fleet[1]);
  });
  test("null once already picked, so a later fleet update does not re-attach", () => {
    expect(pickEmbedPane("w5:p2", fleet, true)).toBe(null);
  });
  test("null while the pane is not listed yet", () => {
    expect(pickEmbedPane("w9:p9", fleet, false)).toBe(null);
  });
  test("null when no pane was requested", () => {
    expect(pickEmbedPane(null, fleet, false)).toBe(null);
  });
  const withFocus = [{ pane_id: "w1:p1", focused: false }, { pane_id: "w5:p2", focused: true }];
  test("bare embed falls back to the focused pane", () => {
    expect(pickEmbedPane(null, withFocus, false, true)).toBe(withFocus[1]);
  });
  test("a wanted pane beats the focused one", () => {
    expect(pickEmbedPane("w1:p1", withFocus, false, true)).toBe(withFocus[0]);
  });
  test("no fallback once picked", () => {
    expect(pickEmbedPane(null, withFocus, true, true)).toBe(null);
  });
});

describe("readEmbedMessage", () => {
  const O = "https://kai.example";
  test("reads attach", () => {
    expect(readEmbedMessage({ origin: O, data: { type: "herdr-embed:attach", pane_id: "w5:p2" } }, O))
      .toEqual({ kind: "attach", pane_id: "w5:p2" });
  });
  test("reads brain", () => {
    expect(readEmbedMessage({ origin: O, data: { type: "herdr-embed:brain" } }, O)).toEqual({ kind: "brain" });
  });
  test("reads view chat/terminal", () => {
    expect(readEmbedMessage({ origin: O, data: { type: "herdr-embed:view", view: "chat" } }, O))
      .toEqual({ kind: "view", view: "chat" });
    expect(readEmbedMessage({ origin: O, data: { type: "herdr-embed:view", view: "terminal" } }, O))
      .toEqual({ kind: "view", view: "terminal" });
  });
  test("ignores view with a bad target", () => {
    for (const view of [undefined, "fleet", "", 1]) {
      expect(readEmbedMessage({ origin: O, data: { type: "herdr-embed:view", view } }, O)).toBe(null);
    }
  });
  test("ignores another origin", () => {
    expect(readEmbedMessage({ origin: "https://evil.example", data: { type: "herdr-embed:brain" } }, O)).toBe(null);
  });
  test("ignores attach without a usable pane id", () => {
    for (const pane_id of [undefined, "", 5, "x".repeat(201)]) {
      expect(readEmbedMessage({ origin: O, data: { type: "herdr-embed:attach", pane_id } }, O)).toBe(null);
    }
  });
  test("ignores unrelated messages", () => {
    for (const data of [null, "herdr-embed:brain", { type: "herdr-input-lock" }]) {
      expect(readEmbedMessage({ origin: O, data }, O)).toBe(null);
    }
  });

  test("reads the browser toggle open and closed", () => {
    expect(readEmbedMessage({ origin: O, data: { type: "herdr-embed:browser", open: true } }, O))
      .toEqual({ kind: "browser", open: true });
    expect(readEmbedMessage({ origin: O, data: { type: "herdr-embed:browser", open: false } }, O))
      .toEqual({ kind: "browser", open: false });
  });
  test("ignores a browser message with a junk open", () => {
    // "false" is a truthy string: accepting a boolean-ish payload would OPEN
    // the view when the host asked to close it, so only a real boolean counts.
    for (const open of [undefined, "false", "true", 0, 1, null, {}]) {
      expect(readEmbedMessage({ origin: O, data: { type: "herdr-embed:browser", open } }, O)).toBe(null);
    }
  });
  test("ignores a browser message from another origin", () => {
    expect(readEmbedMessage({ origin: "https://evil.example", data: { type: "herdr-embed:browser", open: true } }, O))
      .toBe(null);
  });
});

// The sandbox split is the feature's security property: our own proxied shim
// (which we author, and which cannot load at all without allow-same-origin)
// versus any third-party page, which must never get it.
describe("isSharedPath / frameSandbox", () => {
  test("our proxied shared path is ours, mounted or not", () => {
    for (const base of ["", "/chat"]) {
      const url = `${base}/shared/w5%3Ap2/?resize=scale`;
      expect(isSharedPath(url, base)).toBe(true);
      expect(frameSandbox(url, base)).toBe(SANDBOX_SHARED);
    }
  });
  test("a root-absolute /shared/ path is ours on a root mount", () => {
    expect(isSharedPath("/shared/w5:p2/", "")).toBe(true);
    // …and is NOT mistaken for ours when we are mounted elsewhere, unless it
    // carries the prefix — on /chat the frame would 404, not load our shim.
    expect(isSharedPath("/shared/w5:p2/", "/chat")).toBe(false);
    expect(frameSandbox("/shared/w5:p2/", "/chat")).toBe(SANDBOX_FOREIGN);
  });
  test("an absolute third-party URL is never ours, whatever its path", () => {
    for (const url of [
      "http://127.0.0.1:6901/shared.html",
      "https://evil.example/shared/w5:p2/",
      "//evil.example/shared/w5:p2/",
      "https://evil.example/chat/shared/w5:p2/",
    ]) {
      for (const base of ["", "/chat"]) {
        expect(isSharedPath(url, base)).toBe(false);
        expect(frameSandbox(url, base)).toBe(SANDBOX_FOREIGN);
      }
    }
  });
  test("junk and empty paths are not ours", () => {
    for (const url of ["", "/", "/shared/", "/shared/./x", "/shared/../api/state", "/chat", "/chat/shared/"]) {
      expect(isSharedPath(url, "")).toBe(false);
      expect(isSharedPath(url, "/chat")).toBe(false);
    }
  });
  // Percent-encoded escapes. A literal-only ".." test passes these, but the
  // WHATWG URL spec folds %2e as a dot when resolving, so each one lands
  // OUTSIDE the shim while still reading "/shared/..." — and would then be
  // granted allow-same-origin. Measured on 1f620ac: isSharedPath() answered
  // true for every case below, while the browser resolved it to /api/state.
  // The premise is asserted FIRST, so a future change that makes these cases
  // stop escaping cannot leave the test passing vacuously.
  test("percent-encoded dot segments are not ours", () => {
    for (const esc of ["%2e%2e", ".%2e", "%2e.", "%2E%2E", "%2E.", ".%2E"]) {
      const url = `/shared/${esc}/api/state`;
      expect(new URL(url, "https://herdr.invalid").pathname).toBe("/api/state");
      for (const base of ["", "/chat"]) {
        const mounted = `${base}${url}`;
        expect(isSharedPath(mounted, base)).toBe(false);
        expect(frameSandbox(mounted, base)).toBe(SANDBOX_FOREIGN);
      }
    }
  });
  // The encoded separators and control chars: %2f can assemble a ".." the
  // literal test never sees, %5c is a Windows separator, and a control char
  // makes the parsers disagree — which is exactly what an escape needs.
  test("encoded separators and control chars are not ours", () => {
    for (const url of [
      "/shared/%2f%2fevil/api/state",
      "/shared/%2Fapi/state",
      "/shared/w5%3Ap2%5c..%5capi/state",
      "/shared/%5Capi/state",
      "/shared/w5%3Ap2/\u0000api",
      "/shared/w5%3Ap2/\u007fapi",
      "/shared/w5%3Ap2/?u=a\u0000b",
    ]) {
      for (const base of ["", "/chat"]) {
        expect(isSharedPath(`${base}${url}`, base)).toBe(false);
      }
    }
  });
  // An empty segment is not a pane: "/shared//x" has no display to name.
  test("an empty pane segment is not ours", () => {
    for (const base of ["", "/chat"]) {
      expect(isSharedPath(`${base}/shared//x`, base)).toBe(false);
    }
  });
  test("the foreign sandbox never grants same-origin", () => {
    expect(SANDBOX_FOREIGN).not.toContain("allow-same-origin");
    expect(SANDBOX_SHARED).toContain("allow-same-origin");
  });
  test("the message type is the documented one", () => {
    expect(EMBED_MSG.browser).toBe("herdr-embed:browser");
  });
});
