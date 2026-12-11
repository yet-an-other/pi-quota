/**
 * Antigravity provider adapter (via `@estebanforge/pi-antigravity-bridge`).
 *
 * Detects the bridge-registered `antigravity` provider by its
 * `agy-bridge://antigravity` base URL and queries account quota through
 * `agy --print /usage --output-format json`, the same zero-token CLI command
 * `pi-antigravity-bridge` uses. Authentication lives in the local `agy` CLI
 * session rather than Pi's auth registry, so no credentials are read, stored,
 * logged, or rendered.
 *
 * The CLI payload is first-party but undocumented: parsing is strict at the
 * boundary, invalid buckets are dropped, and missing values remain unknown —
 * never zero. When multiple model groups are returned (e.g., Gemini vs.
 * Claude/GPT), an active `modelId` selects its matching group for concise
 * footer display; without a matching model id all groups are reported.
 */

import { spawn, type ChildProcess } from "node:child_process";
import {
  asFiniteNumber,
  buildQuotaSourceMeta,
  isRecord,
  type CommandResult,
  type ProviderAdapterDeps,
  type QuotaSourceClassification,
  type QuotaSnapshot,
  type QuotaWindow,
  type UnavailableReason,
  unavailableSnapshot,
} from "../quota-contract.ts";
import { formatWindowDuration } from "../quota-time.ts";

export const ANTIGRAVITY_PROVIDER = "antigravity";
export const ANTIGRAVITY_BRIDGE_BASE_URL = "agy-bridge://antigravity";
export const ANTIGRAVITY_TIMEOUT_MS = 30_000;

export const ANTIGRAVITY_SOURCE: QuotaSourceClassification = {
  kind: "first-party-private",
};

const MAX_STDOUT_CHARS = 1024 * 1024;
const MAX_STDERR_CHARS = 64 * 1024;

const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

const AUTH_ERROR_PATTERN =
  /(?:authentication\s+required|not\s+logged\s+in(?:\s+to|to)?\s+antigravity|oauth\s+session\s+expired|token\s+(?:has\s+)?(?:expired|revoked|invalid)|invalid\s+token|invalid_grant|\bunauthenticated\b|\bHTTP\s*401\b|\bcode["\s:]+401\b|error\s+getting\s+token\s+source)/iu;

const WINDOW_DURATION_WORDS: Readonly<Record<string, number>> = {
  hourly: 3_600,
  daily: 86_400,
  weekly: 7 * 86_400,
};

const DURATION_UNITS: Readonly<Record<string, number>> = {
  m: 60,
  h: 3_600,
  d: 86_400,
  w: 7 * 86_400,
};

interface ParsedBucket {
  readonly id: string;
  readonly rawId?: string;
  readonly baseLabel: string;
  readonly remainingPercent: number;
  readonly durationSeconds?: number;
  readonly resetAtSeconds?: number;
}

interface ParsedGroup {
  readonly name: string;
  readonly description?: string;
  readonly buckets: readonly ParsedBucket[];
}

function killProcessTree(child: ChildProcess): void {
  try {
    if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    // Process or process group may have already exited.
  }
}

/**
 * Spawns `agy` detached on POSIX so its embedded TUI libs cannot query pi's
 * controlling terminal, with bounded output and abort-driven tree cleanup.
 */
function defaultRunCommand(
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<CommandResult> {
  if (signal?.aborted) {
    return Promise.resolve({ exitCode: null, stdout: "", stderr: "", errorCode: "ABORT_ERR" });
  }

  return new Promise<CommandResult>((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child: ChildProcess;

    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const onAbort = () => {
      killProcessTree(child);
      finish({ exitCode: null, stdout: "", stderr: "", errorCode: "ABORT_ERR" });
    };

    try {
      child = spawn(command, args, {
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "SPAWN_ERR";
      finish({ exitCode: null, stdout: "", stderr: "", errorCode: code });
      return;
    }

    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    child.stdout?.on("data", (chunk: string) => {
      if (settled) return;
      if (stdout.length + chunk.length > MAX_STDOUT_CHARS) {
        killProcessTree(child);
        finish({ exitCode: null, stdout: "", stderr: "", errorCode: "OUTPUT_CAP" });
        return;
      }
      stdout += chunk;
    });

    child.stderr?.on("data", (chunk: string) => {
      if (settled || stderr.length >= MAX_STDERR_CHARS) return;
      stderr += chunk.slice(0, MAX_STDERR_CHARS - stderr.length);
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      finish({ exitCode: null, stdout: "", stderr: "", errorCode: error.code ?? "SPAWN_ERR" });
    });

    child.on("close", (exitCode) => {
      finish({ exitCode, stdout, stderr });
    });
  });
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = asNonEmptyString(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function parseWindowDuration(windowTag: string | undefined): number | undefined {
  if (windowTag === undefined) return undefined;
  const normalized = windowTag.toLowerCase();
  const named = WINDOW_DURATION_WORDS[normalized];
  if (named !== undefined) return named;

  const match = /^(\d+)([mhdw])$/u.exec(normalized);
  if (!match) return undefined;
  const count = Number(match[1]);
  const unit = DURATION_UNITS[match[2]!];
  if (!Number.isSafeInteger(count) || count <= 0 || unit === undefined) return undefined;
  const seconds = count * unit;
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
}

function parseResetTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || !ISO_TIMESTAMP.test(value)) return undefined;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && milliseconds >= 0 ? milliseconds / 1000 : undefined;
}

function parseBucket(
  value: unknown,
  groupIndex: number,
  bucketIndex: number,
): ParsedBucket | undefined {
  if (!isRecord(value)) return undefined;

  const fraction =
    asFiniteNumber(value["remaining_fraction"]) ??
    asFiniteNumber(value["remainingFraction"]) ??
    asFiniteNumber(value["remaining"]);
  if (fraction === undefined) return undefined;

  const rawId = asNonEmptyString(value["id"]);
  const name = firstString(value, ["name", "id"]);
  const windowTag = asNonEmptyString(value["window"]);
  if (name === undefined && windowTag === undefined) return undefined;

  const durationSeconds = parseWindowDuration(windowTag);
  const baseLabel =
    durationSeconds !== undefined
      ? formatWindowDuration(durationSeconds)
      : (windowTag ?? name!);
  const resetAtSeconds = parseResetTimestamp(value["reset_time"] ?? value["resetTime"]);
  const remainingPercent = Math.round(Math.min(1, Math.max(0, fraction)) * 100);

  return {
    id: `antigravity-${rawId ?? `${groupIndex}-${windowTag ?? bucketIndex}`}`,
    ...(rawId === undefined ? {} : { rawId }),
    baseLabel,
    remainingPercent,
    ...(durationSeconds === undefined ? {} : { durationSeconds }),
    ...(resetAtSeconds === undefined ? {} : { resetAtSeconds }),
  };
}

function parseGroup(value: unknown, groupIndex: number): ParsedGroup | undefined {
  if (!isRecord(value)) return undefined;
  const name = asNonEmptyString(value["name"]);
  if (name === undefined || !Array.isArray(value["buckets"])) return undefined;

  const buckets = value["buckets"]
    .map((entry, bucketIndex) => parseBucket(entry, groupIndex, bucketIndex))
    .filter((bucket): bucket is ParsedBucket => bucket !== undefined);
  if (buckets.length === 0) return undefined;

  const description = asNonEmptyString(value["description"]);
  return {
    name,
    ...(description === undefined ? {} : { description }),
    buckets,
  };
}

function containsWord(text: string | undefined, word: string): boolean {
  if (text === undefined) return false;
  return new RegExp(`\\b${word}\\b`, "iu").test(text);
}

function matchGroupForModel(
  groups: readonly ParsedGroup[],
  modelId: string | undefined,
): ParsedGroup | undefined {
  if (modelId === undefined) return undefined;
  const family = /^[a-z]+/u.exec(modelId.trim().toLowerCase())?.[0];
  if (family === undefined) return undefined;

  const byName = groups.filter((group) => containsWord(group.name, family));
  if (byName.length === 1) return byName[0];

  const byDescription = groups.filter((group) => containsWord(group.description, family));
  if (byDescription.length === 1) return byDescription[0];

  const bucketPrefix = family === "gemini" ? "gemini-" : family === "claude" || family === "gpt" ? "3p-" : undefined;
  if (bucketPrefix === undefined) return undefined;

  const byBucketPrefix = groups.filter((group) =>
    group.buckets.some((bucket) => bucket.rawId?.toLowerCase().startsWith(bucketPrefix)),
  );
  return byBucketPrefix.length === 1 ? byBucketPrefix[0] : undefined;
}

function isBridgeBaseUrl(baseUrl: string | undefined): boolean {
  return baseUrl !== undefined && baseUrl.replace(/\/+$/u, "") === ANTIGRAVITY_BRIDGE_BASE_URL;
}

function toQuotaWindows(
  groups: readonly ParsedGroup[],
  prefixGroupName: boolean,
): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  const seenIds = new Set<string>();
  for (const group of groups) {
    for (const bucket of group.buckets) {
      if (seenIds.has(bucket.id)) continue;
      seenIds.add(bucket.id);
      windows.push({
        id: bucket.id,
        label: prefixGroupName ? `${group.name} · ${bucket.baseLabel}` : bucket.baseLabel,
        remainingPercent: bucket.remainingPercent,
        ...(bucket.durationSeconds === undefined ? {} : { durationSeconds: bucket.durationSeconds }),
        ...(bucket.resetAtSeconds === undefined ? {} : { resetAtSeconds: bucket.resetAtSeconds }),
      });
    }
  }
  return windows;
}

export async function fetchAntigravityQuotaSnapshot(
  deps: ProviderAdapterDeps,
): Promise<QuotaSnapshot> {
  const nowSeconds = deps.nowSeconds();
  const source = buildQuotaSourceMeta(ANTIGRAVITY_SOURCE, nowSeconds);
  const unavailable = (reason: UnavailableReason) =>
    unavailableSnapshot(ANTIGRAVITY_PROVIDER, ANTIGRAVITY_SOURCE, reason, source.fetchedAtSeconds);

  if (!isBridgeBaseUrl(deps.providerBaseUrl)) return unavailable("unsupported");

  const binary = process.env["AGY_BIN"]?.trim() || "agy";
  const timeoutSeconds = Math.ceil(ANTIGRAVITY_TIMEOUT_MS / 1000);
  const runCommand = deps.runCommand ?? defaultRunCommand;

  let result: CommandResult;
  try {
    result = await runCommand(
      binary,
      ["--print", "/usage", "--output-format", "json", "--print-timeout", `${timeoutSeconds}s`],
      deps.signal,
    );
  } catch {
    return unavailable("transient");
  }

  if (result.errorCode === "ENOENT") return unavailable("unsupported");
  if (result.errorCode === "OUTPUT_CAP") return unavailable("schema-drift");
  if (result.errorCode !== undefined) return unavailable("transient");

  if (result.exitCode !== 0) {
    if (AUTH_ERROR_PATTERN.test(result.stderr) || AUTH_ERROR_PATTERN.test(result.stdout)) {
      return unavailable("auth-required");
    }
    return unavailable("transient");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return unavailable("schema-drift");
  }
  if (!isRecord(parsed)) return unavailable("schema-drift");

  // Unwrap a stream-json result envelope when present; print mode answers at top level.
  const inner = parsed["event"] !== undefined ? parsed["result"] : parsed;
  if (!isRecord(inner)) return unavailable("schema-drift");

  const status = asNonEmptyString(inner["status"])?.toUpperCase();
  if (status !== undefined && status !== "SUCCESS" && status !== "OK") {
    const diagnostic = firstString(inner, ["error", "message", "response"]) ?? "";
    return unavailable(AUTH_ERROR_PATTERN.test(diagnostic) ? "auth-required" : "transient");
  }

  const command = inner["command"];
  if (!isRecord(command) || command["name"] !== "usage") return unavailable("schema-drift");

  const data = isRecord(command["data"])
    ? command["data"]
    : isRecord(inner["data"])
      ? inner["data"]
      : undefined;
  if (data === undefined || !Array.isArray(data["groups"])) return unavailable("schema-drift");

  const groups = data["groups"]
    .map((group, index) => parseGroup(group, index))
    .filter((group): group is ParsedGroup => group !== undefined);
  if (groups.length === 0) return unavailable("schema-drift");

  const matchedGroup = groups.length === 1
    ? groups[0]
    : matchGroupForModel(groups, deps.modelId);
  const windows = matchedGroup !== undefined
    ? toQuotaWindows([matchedGroup], false)
    : toQuotaWindows(groups, true);
  if (windows.length === 0) return unavailable("schema-drift");

  return { status: "available", provider: ANTIGRAVITY_PROVIDER, windows, source };
}
