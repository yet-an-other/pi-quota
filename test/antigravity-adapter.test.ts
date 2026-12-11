import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ANTIGRAVITY_PROVIDER,
  fetchAntigravityQuotaSnapshot,
} from "../src/providers/antigravity.ts";
import {
  GEMINI_5H_RESET,
  GEMINI_WEEKLY_RESET,
  NOW,
  VALID_PAYLOAD,
  antigravityDeps,
  assertUnavailable,
  okCommand,
  stubRunCommand,
} from "./antigravity-fixtures.ts";

describe("Antigravity adapter: validated windows and group matching", () => {
  it("normalizes Gemini group windows when a Gemini model is active", async () => {
    const { runCommand, calls } = stubRunCommand();
    const snapshot = await fetchAntigravityQuotaSnapshot(
      antigravityDeps({ modelId: "gemini-4-neon", runCommand }),
    );

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.args, [
      "--print",
      "/usage",
      "--output-format",
      "json",
      "--print-timeout",
      "30s",
    ]);
    assert.deepEqual(snapshot, {
      status: "available",
      provider: ANTIGRAVITY_PROVIDER,
      source: { kind: "first-party-private", fetchedAtSeconds: NOW },
      windows: [
        {
          id: "antigravity-gemini-weekly",
          label: "7d",
          remainingPercent: 97,
          durationSeconds: 7 * 86_400,
          resetAtSeconds: Date.parse(GEMINI_WEEKLY_RESET) / 1000,
        },
        {
          id: "antigravity-gemini-5h",
          label: "5h",
          remainingPercent: 89,
          durationSeconds: 5 * 3_600,
          resetAtSeconds: Date.parse(GEMINI_5H_RESET) / 1000,
        },
      ],
    });
  });

  it("selects the third-party group when a Claude or GPT model is active", async () => {
    for (const modelId of ["claude-sonnet-5-5", "claude-opus-5-5", "gpt-5"]) {
      const snapshot = await fetchAntigravityQuotaSnapshot(antigravityDeps({ modelId }));

      assert.equal(snapshot.status, "available");
      assert.deepEqual(snapshot.windows, [
        {
          id: "antigravity-3p-weekly",
          label: "7d",
          remainingPercent: 72,
          durationSeconds: 7 * 86_400,
        },
        {
          id: "antigravity-3p-5h",
          label: "5h",
          remainingPercent: 51,
          durationSeconds: 5 * 3_600,
        },
      ]);
    }
  });

  it("matches groups by description when the model family only appears there", async () => {
    const snapshot = await fetchAntigravityQuotaSnapshot(
      antigravityDeps({ modelId: "orchestrator-neon" }),
    );

    assert.equal(snapshot.status, "available");
    assert.deepEqual(
      snapshot.windows.map((w) => w.id),
      ["antigravity-gemini-weekly", "antigravity-gemini-5h"],
    );
  });

  it("returns all groups with group-prefixed labels when no model id is active", async () => {
    const snapshot = await fetchAntigravityQuotaSnapshot(
      antigravityDeps({ modelId: undefined }),
    );

    assert.equal(snapshot.status, "available");
    assert.deepEqual(
      snapshot.windows.map((w) => ({ id: w.id, label: w.label, remainingPercent: w.remainingPercent })),
      [
        { id: "antigravity-gemini-weekly", label: "Gemini Models · 7d", remainingPercent: 97 },
        { id: "antigravity-gemini-5h", label: "Gemini Models · 5h", remainingPercent: 89 },
        { id: "antigravity-3p-weekly", label: "Claude and GPT models · 7d", remainingPercent: 72 },
        { id: "antigravity-3p-5h", label: "Claude and GPT models · 5h", remainingPercent: 51 },
      ],
    );
  });

  it("unwraps a stream-json result envelope and clamps out-of-range fractions", async () => {
    const payload = {
      event: "result",
      result: {
        status: "OK",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { id: "over", name: "Over", window: "5h", remainingFraction: 1.4 },
                  { id: "under", name: "Under", window: "weekly", remainingFraction: -0.2 },
                  { id: "bad", name: "Bad", window: "5h", remaining_fraction: "nope" },
                ],
              },
            ],
          },
        },
      },
    };
    const snapshot = await fetchAntigravityQuotaSnapshot(
      antigravityDeps({ runCommand: stubRunCommand(() => okCommand(payload)).runCommand }),
    );

    assert.equal(snapshot.status, "available");
    assert.deepEqual(snapshot.windows, [
      { id: "antigravity-over", label: "5h", remainingPercent: 100, durationSeconds: 18_000 },
      { id: "antigravity-under", label: "7d", remainingPercent: 0, durationSeconds: 604_800 },
    ]);
  });

  it("honors AGY_BIN when resolving the CLI binary", async () => {
    const previous = process.env["AGY_BIN"];
    process.env["AGY_BIN"] = "/custom/bin/agy";
    try {
      const { runCommand, calls } = stubRunCommand();
      await fetchAntigravityQuotaSnapshot(antigravityDeps({ runCommand }));
      assert.equal(calls[0]?.command, "/custom/bin/agy");
    } finally {
      if (previous === undefined) delete process.env["AGY_BIN"];
      else process.env["AGY_BIN"] = previous;
    }
  });
});

describe("Antigravity adapter: bridge detection and failures", () => {
  it("returns unsupported without spawning when providerBaseUrl is not antigravity-bridge", async () => {
    for (const providerBaseUrl of [undefined, "https://antigravity.example.com", "agy-bridge://other"]) {
      const { runCommand, calls } = stubRunCommand();
      const snapshot = await fetchAntigravityQuotaSnapshot(
        antigravityDeps({ providerBaseUrl, runCommand }),
      );
      assertUnavailable(snapshot, "unsupported");
      assert.equal(calls.length, 0);
    }
  });

  it("maps missing binary (ENOENT) to unsupported", async () => {
    const { runCommand } = stubRunCommand(() => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      errorCode: "ENOENT",
    }));
    const snapshot = await fetchAntigravityQuotaSnapshot(antigravityDeps({ runCommand }));
    assertUnavailable(snapshot, "unsupported");
  });

  it("maps CLI auth failures to auth-required", async () => {
    const { runCommand } = stubRunCommand(() => ({
      exitCode: 1,
      stdout: "",
      stderr: "Authentication required: not logged in to Antigravity",
    }));
    const snapshot = await fetchAntigravityQuotaSnapshot(antigravityDeps({ runCommand }));
    assertUnavailable(snapshot, "auth-required");
  });

  it("maps non-zero exit and abort errors to transient", async () => {
    for (const result of [
      { exitCode: 1, stdout: "", stderr: "network timeout" },
      { exitCode: null, stdout: "", stderr: "", errorCode: "ABORT_ERR" },
    ]) {
      const { runCommand } = stubRunCommand(() => result);
      const snapshot = await fetchAntigravityQuotaSnapshot(antigravityDeps({ runCommand }));
      assertUnavailable(snapshot, "transient");
    }
  });

  it("maps malformed, non-usage, and empty-group payloads to schema-drift", async () => {
    for (const result of [
      { exitCode: 0, stdout: "not json", stderr: "" },
      okCommand({ status: "SUCCESS", command: { name: "other", data: { groups: [] } } }),
      okCommand({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }),
      { exitCode: null, stdout: "", stderr: "", errorCode: "OUTPUT_CAP" },
    ]) {
      const { runCommand } = stubRunCommand(() => result);
      const snapshot = await fetchAntigravityQuotaSnapshot(antigravityDeps({ runCommand }));
      assertUnavailable(snapshot, "schema-drift");
    }
  });

  it("maps non-SUCCESS command status to transient or auth-required", async () => {
    const transient = await fetchAntigravityQuotaSnapshot(
      antigravityDeps({
        runCommand: stubRunCommand(() => okCommand({ status: "ERROR", error: "upstream 503" })).runCommand,
      }),
    );
    assertUnavailable(transient, "transient");

    const auth = await fetchAntigravityQuotaSnapshot(
      antigravityDeps({
        runCommand: stubRunCommand(() =>
          okCommand({ status: "ERROR", error: "OAuth session expired" }),
        ).runCommand,
      }),
    );
    assertUnavailable(auth, "auth-required");
  });

  it("accepts a valid payload with trailing slash on bridge base URL", async () => {
    const snapshot = await fetchAntigravityQuotaSnapshot(
      antigravityDeps({
        providerBaseUrl: "agy-bridge://antigravity/",
        runCommand: stubRunCommand(() => okCommand(VALID_PAYLOAD)).runCommand,
      }),
    );
    assert.equal(snapshot.status, "available");
  });
});
