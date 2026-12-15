export class HttpError extends Error {
  override name = 'HttpError';
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface RequestOptions extends RequestInit {
  timeoutMs?: number;
  /** Total attempts. Only use above 1 for requests that are safe to repeat. */
  attempts?: number;
  retryDelayMs?: number;
}

const TRANSIENT = new Set([429, 500, 502, 503, 504, 524]);

export async function request(url: string, options: RequestOptions = {}): Promise<Response> {
  const { timeoutMs = 30_000, attempts = 1, retryDelayMs = 500, ...init } = options;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) return response;
      const body = (await response.text()).slice(0, 500);
      // The path only: query strings and hosts can carry identifiers.
      const what = `${init.method ?? 'GET'} ${new URL(url).pathname}`;
      throw new HttpError(response.status, `${what} -> ${response.status}: ${body}`);
    } catch (error) {
      const retryable = !(error instanceof HttpError) || TRANSIENT.has(error.status);
      if (attempt >= attempts || !retryable) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * 2 ** (attempt - 1)));
    }
  }
}
