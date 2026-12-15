import type { GenerationSpec } from '@yelio/contracts';

export interface OutputRef {
  filename: string;
  subfolder: string;
  type: string;
}

export type ProviderStatus =
  /** The provider has never heard of this id: safe to submit. */
  | { state: 'unknown' }
  | { state: 'queued' }
  | { state: 'running' }
  | { state: 'succeeded'; outputs: OutputRef[] }
  | { state: 'failed'; error: string };

export interface SubmitRequest {
  spec: GenerationSpec;
  /** Chosen by the caller and persisted before submitting. */
  externalId: string;
  filenamePrefix: string;
  /** Name returned by uploadInput, for image-to-video. */
  inputImage?: string;
}

export interface VideoProvider {
  readonly id: 'comfyui' | 'hosted';
  isReady(): Promise<boolean>;
  uploadInput(data: Uint8Array, name: string): Promise<string>;
  submit(request: SubmitRequest): Promise<{ externalId: string }>;
  /** The source of truth for completion. */
  poll(externalId: string): Promise<ProviderStatus>;
  /** Best-effort progress (0-100). Losing it never loses a job. Returns an unsubscribe. */
  watch(externalId: string, onProgress: (percent: number) => void): () => void;
  fetchOutput(ref: OutputRef): Promise<Uint8Array>;
  cancel(externalId: string): Promise<void>;
}

/** The provider rejected the request itself; retrying the same request cannot help. */
export class ProviderRejectedError extends Error {
  override name = 'ProviderRejectedError';
}

/**
 * Upper-bound runtime used for reservations. Video is the model card's worst case
 * (under 9 minutes per 5 s clip); replace both with measured numbers after the M1b benchmark.
 */
export function estimateSeconds(spec: GenerationSpec): number {
  return spec.kind === 'TEXT_TO_IMAGE' ? 60 : Math.ceil((540 * spec.params.lengthFrames) / 121);
}
