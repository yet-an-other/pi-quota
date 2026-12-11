/**
 * Quota contract: shared types and pure validation guards.
 *
 * A provider adapter resolves Pi authentication, verifies the provider
 * origin, fetches provider data, validates it, and returns a quota snapshot.
 * Validation is strict at the adapter boundary: invalid values are dropped
 * and missing values remain unknown — never zero.
 */

import type { NowSeconds } from "./quota-time.ts";

/** Minimal resolved-auth shape adapters need from Pi's provider auth registry. */
export interface ResolvedProviderAuth {
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string | null>>;
  readonly baseUrl?: string;
}

/** Minimal subprocess result used by CLI-backed provider adapters. */
export interface CommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorCode?: string;
}

export type RunCommand = (
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
) => Promise<CommandResult>;

/**
 * Dependencies every provider adapter receives from the dispatch path.
 * Adapters ignore the fields they do not need.
 */
export interface ProviderAdapterDeps {
  /** Effective base URL of the active model, supplied by Pi. */
  readonly providerBaseUrl?: string | undefined;
  /** Active model id when the provider is selected, supplied by Pi. */
  readonly modelId?: string | undefined;
  resolveAuth(): Promise<ResolvedProviderAuth | undefined>;
  readonly fetchFn: typeof fetch;
  readonly runCommand?: RunCommand | undefined;
  readonly nowSeconds: NowSeconds;
  readonly signal?: AbortSignal;
}

/** Stability classification of a provider quota source. */
export type QuotaSourceKind = "public" | "first-party-private" | "experimental";

export interface QuotaSourceMeta {
  readonly kind: QuotaSourceKind;
  readonly detailUrl?: string;
  /** Unix epoch seconds at which the snapshot was produced. */
  readonly fetchedAtSeconds: number;
}

/** Static source identity: stability classification and detail link, without a fetch timestamp. */
export interface QuotaSourceClassification {
  readonly kind: QuotaSourceKind;
  readonly detailUrl?: string;
}

/** A validated provider-reported allowance period. */
export interface QuotaWindow {
  /** Stable identifier, unique within a provider snapshot. */
  readonly id: string;
  /** Display label, typically derived from the window duration. */
  readonly label: string;
  /** Verified remaining percentage, 0–100 inclusive. */
  readonly remainingPercent: number;
  readonly durationSeconds?: number;
  /** Unix epoch seconds at which the window resets. */
  readonly resetAtSeconds?: number;
  readonly blocked?: boolean;
}

export type UnavailableReason =
  | "unsupported"
  | "auth-unavailable"
  | "auth-required"
  | "schema-drift"
  | "transient"
  | "ambiguous";

export type QuotaSnapshot =
  | {
      readonly status: "available";
      readonly provider: string;
      readonly windows: readonly QuotaWindow[];
      readonly source: QuotaSourceMeta;
    }
  | {
      readonly status: "unavailable";
      readonly provider: string;
      readonly reason: UnavailableReason;
      readonly source: QuotaSourceMeta;
    };

export type RenderableQuotaSnapshot = Extract<QuotaSnapshot, { status: "available" }>;

/** Renderable snapshots carry displayable quota data; unavailable ones do not. */
export function isRenderableQuotaSnapshot(
  snapshot: QuotaSnapshot | undefined,
): snapshot is RenderableQuotaSnapshot {
  return snapshot?.status === "available";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns the value when it is a finite number, otherwise unknown. */
export function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Derives remaining percent from a validated consumed percent.
 * Consumed values outside 0–100 are clamped, never treated as exact.
 */
export function clampRemainingPercent(usedPercent: number): number {
  return Math.min(100, Math.max(0, 100 - usedPercent));
}

/**
 * Orders validated quota windows by ascending duration, preserving snapshot
 * order for ties and unknown durations (unknown sorts last).
 */
export function orderQuotaWindows(windows: readonly QuotaWindow[]): QuotaWindow[] {
  return windows
    .map((quotaWindow, index) => ({ quotaWindow, index }))
    .sort((a, b) => {
      const durationA = a.quotaWindow.durationSeconds ?? Number.POSITIVE_INFINITY;
      const durationB = b.quotaWindow.durationSeconds ?? Number.POSITIVE_INFINITY;
      if (durationA !== durationB) return durationA - durationB;
      return a.index - b.index;
    })
    .map(({ quotaWindow }) => quotaWindow);
}

/** Stamps a fetch timestamp onto a static source classification. */
export function buildQuotaSourceMeta(
  classification: QuotaSourceClassification,
  fetchedAtSeconds: number,
): QuotaSourceMeta {
  return {
    kind: classification.kind,
    ...(classification.detailUrl === undefined ? {} : { detailUrl: classification.detailUrl }),
    fetchedAtSeconds,
  };
}

/** Builds an unavailable quota snapshot from a provider's static source identity. */
export function unavailableSnapshot(
  provider: string,
  classification: QuotaSourceClassification,
  reason: UnavailableReason,
  fetchedAtSeconds: number,
): QuotaSnapshot {
  return {
    status: "unavailable",
    provider,
    reason,
    source: buildQuotaSourceMeta(classification, fetchedAtSeconds),
  };
}
