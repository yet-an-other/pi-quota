import assert from "node:assert/strict";
import type { CommandResult, ProviderAdapterDeps, RunCommand } from "../src/quota-contract.ts";
import { ANTIGRAVITY_BRIDGE_BASE_URL } from "../src/providers/antigravity.ts";

export const NOW = 1_735_689_000;
export const GEMINI_5H_RESET = "2025-01-01T03:50:00Z";
export const GEMINI_WEEKLY_RESET = "2025-01-07T00:00:00Z";

export const VALID_PAYLOAD = {
  conversation_id: "",
  status: "SUCCESS",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          description:
            "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Orchestrator (Neon)",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.966724693775177,
              reset_time: GEMINI_WEEKLY_RESET,
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.8868987560272217,
              reset_time: GEMINI_5H_RESET,
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.724,
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.512,
            },
          ],
        },
      ],
    },
  },
};

export interface CommandCall {
  command: string;
  args: readonly string[];
  signal: AbortSignal | undefined;
}

export function okCommand(payload: unknown): CommandResult {
  return { exitCode: 0, stdout: JSON.stringify(payload), stderr: "" };
}

export function stubRunCommand(
  handler: (call: CommandCall) => CommandResult | Promise<CommandResult> = () =>
    okCommand(VALID_PAYLOAD),
) {
  const calls: CommandCall[] = [];
  const runCommand: RunCommand = async (command, args, signal) => {
    const call: CommandCall = { command, args, signal };
    calls.push(call);
    return handler(call);
  };
  return { runCommand, calls };
}

export function antigravityDeps(
  overrides: Partial<ProviderAdapterDeps> = {},
): ProviderAdapterDeps {
  return {
    providerBaseUrl: ANTIGRAVITY_BRIDGE_BASE_URL,
    modelId: "gemini-4-neon",
    resolveAuth: async () => ({ apiKey: "not-used" }),
    fetchFn: (async () => {
      throw new Error("Antigravity adapter must not issue HTTP requests");
    }) as typeof fetch,
    runCommand: stubRunCommand().runCommand,
    nowSeconds: () => NOW,
    ...overrides,
  };
}

export function assertUnavailable(snapshot: unknown, reason: string): void {
  assert.equal((snapshot as { status: string }).status, "unavailable");
  assert.equal((snapshot as { reason: string }).reason, reason);
}
