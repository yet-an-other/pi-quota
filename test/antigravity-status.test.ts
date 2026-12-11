import assert from "node:assert/strict";
import { describe, it } from "node:test";
import registerExtension from "../src/index.ts";
import {
  ANTIGRAVITY_BRIDGE_BASE_URL,
  ANTIGRAVITY_TIMEOUT_MS,
} from "../src/providers/antigravity.ts";
import { createContext, createExtensionHost } from "./mock-host.ts";
import { NOW, VALID_PAYLOAD, okCommand, stubRunCommand } from "./antigravity-fixtures.ts";

describe("Antigravity footer and /quota status", () => {
  it("renders active Gemini model quota in the footer and updates when switching to Claude", async () => {
    const host = createExtensionHost();
    const { runCommand, calls } = stubRunCommand(() => okCommand(VALID_PAYLOAD));
    registerExtension(host.api, { runCommand, nowSeconds: () => NOW });
    const { ctx, statusCalls } = createContext({
      provider: "antigravity",
      modelId: "gemini-4-neon",
      modelBaseUrl: ANTIGRAVITY_BRIDGE_BASE_URL,
      auth: { apiKey: "not-used" },
    });

    await host.emit("session_start", { reason: "startup" }, ctx);
    assert.deepEqual(statusCalls, [
      { id: "pi-quota", text: undefined },
      { id: "pi-quota", text: "◷ 5h: 89% ↻ 4h0m · 7d: 97% ↻ 6d0h" },
    ]);

    await host.emit(
      "model_select",
      {
        model: {
          provider: "antigravity",
          id: "claude-sonnet-5-5",
          baseUrl: ANTIGRAVITY_BRIDGE_BASE_URL,
        },
      },
      ctx,
    );
    assert.equal(statusCalls.at(-1)?.text, "◷ 5h: 51% · 7d: 72%");
    assert.equal(calls.length, 2);
  });

  it("shows all Antigravity groups in /quota when another provider is active", async () => {
    const host = createExtensionHost();
    const { runCommand } = stubRunCommand(() => okCommand(VALID_PAYLOAD));
    registerExtension(host.api, {
      runCommand,
      fetchFn: (async () => new Response("{}", { status: 404 })) as typeof fetch,
      nowSeconds: () => NOW,
    });
    const { ctx, customViews } = createContext({
      provider: "anthropic",
      modelBaseUrl: "https://api.anthropic.com",
      providerBaseUrls: {
        antigravity: ANTIGRAVITY_BRIDGE_BASE_URL,
      },
    });

    await host.runCommand("quota", "", ctx);

    const details = customViews.at(-1)?.join("\n") ?? "";
    assert.match(details, /Antigravity\s+\n/u);
    assert.doesNotMatch(details, /Antigravity \(active\)/u);
    assert.match(details, /Gemini Models · 5h: 89% remaining/u);
    assert.match(details, /Gemini Models · 7d: 97% remaining/u);
    assert.match(details, /Claude and GPT models · 5h: 51% remaining/u);
    assert.match(details, /Claude and GPT models · 7d: 72% remaining/u);
  });

  it("uses the 30s Antigravity timeout budget instead of the 8s HTTP default", async () => {
    const delays: number[] = [];
    const host = createExtensionHost();
    const { runCommand } = stubRunCommand(() => okCommand(VALID_PAYLOAD));
    registerExtension(host.api, {
      runCommand,
      nowSeconds: () => NOW,
      scheduleTimeout: (_cb, delayMs) => {
        delays.push(delayMs);
        return () => {};
      },
    });
    const { ctx } = createContext({
      provider: "antigravity",
      modelId: "gemini-4-neon",
      modelBaseUrl: ANTIGRAVITY_BRIDGE_BASE_URL,
    });

    await host.emit("session_start", { reason: "startup" }, ctx);
    assert.deepEqual(delays, [ANTIGRAVITY_TIMEOUT_MS]);
  });

  it("leaves the footer empty when the antigravity-bridge base URL is absent", async () => {
    const host = createExtensionHost();
    const { runCommand, calls } = stubRunCommand();
    registerExtension(host.api, { runCommand, nowSeconds: () => NOW });
    const { ctx, statusCalls } = createContext({
      provider: "antigravity",
      modelId: "gemini-4-neon",
      modelBaseUrl: "https://other.example.com",
    });

    await host.emit("session_start", { reason: "startup" }, ctx);

    assert.deepEqual(statusCalls, [{ id: "pi-quota", text: undefined }]);
    assert.equal(calls.length, 0);
  });
});
