import type { Db } from '@yelio/db';
import type { BudgetLedger } from '@yelio/budget';
import type { CloudGpu, VideoProvider } from '@yelio/providers';
import type { Logger } from '@yelio/telemetry';

export const COMFY_PORT = 8188;

export interface GpuSettings {
  gpuType: string;
  podNamespace: string;
  monthlyLimitMicros: bigint;
  sessionMaxMicros: bigint;
  idleMs: number;
  bootTimeoutMs: number;
  pollMs: number;
  /** Reservation = estimated runtime x this factor. */
  safetyFactor: number;
  /** Separates fake spend from real spend in the ledger. */
  ledgerPrefix: string;
  podToken(sessionId: string): string;
}

export interface Deps {
  db: Db;
  ledger: BudgetLedger;
  cloud: CloudGpu;
  providerFor(podUrl: string, token: string): VideoProvider;
  settings: GpuSettings;
  log: Logger;
  now: () => Date;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
