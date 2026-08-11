import { type AdapterError, type Result, ok, err } from '../domain/types.ts';

export interface GraphTransport {
  get(path: string, params: Record<string, string>): Promise<Result<unknown, AdapterError>>;
  post(path: string, body: Record<string, string>): Promise<Result<unknown, AdapterError>>;
}

export interface GraphErrorBody {
  error?: { code?: number; error_subcode?: number; message?: string; type?: string };
}

// Meta reports quota as a rolling percentage, not a remaining count, so the useful move is
// throttling at ~80% rather than waiting for the error. Business-use-case usage is per
// business asset, which lines up with per connected account.
export function usageHeaderPressure(headers: Headers): number | null {
  const raw = headers.get('x-business-use-case-usage') ?? headers.get('x-app-usage');
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const buckets = Array.isArray(parsed)
      ? parsed
      : Object.values(parsed as Record<string, unknown>).flat();
    let peak = 0;
    for (const b of buckets) {
      if (typeof b !== 'object' || b === null) continue;
      for (const k of ['call_count', 'total_cputime', 'total_time']) {
        const v = (b as Record<string, unknown>)[k];
        if (typeof v === 'number' && v > peak) peak = v;
      }
    }
    return peak;
  } catch {
    return null;
  }
}

export function classifyGraphError(status: number, body: GraphErrorBody): AdapterError {
  const code = body.error?.code;
  const subcode = body.error?.error_subcode;
  const message = body.error?.message ?? `HTTP ${status}`;

  if (code === 4 || code === 17 || code === 32 || code === 613) {
    return { kind: 'rateLimited', retryAfterSec: 600 };
  }
  if (code === 190) {
    return { kind: 'authExpired', code: `190/${subcode ?? 0}` };
  }
  if (code === 10 || code === 200 || code === 803) {
    return { kind: 'permanent', code: `${code}: ${message}` };
  }
  if (status === 429) return { kind: 'rateLimited', retryAfterSec: 600 };
  if (status >= 500) return { kind: 'transient', code: `${status}` };
  if (status >= 400) return { kind: 'permanent', code: `${code ?? status}: ${message}` };
  return { kind: 'transient', code: `${status}` };
}

export function makeFetchTransport(baseUrl: string, accessToken: string): GraphTransport {
  const call = async (
    method: 'GET' | 'POST',
    path: string,
    data: Record<string, string>,
  ): Promise<Result<unknown, AdapterError>> => {
    const url = new URL(`${baseUrl}${path}`);
    const payload = { ...data, access_token: accessToken };
    if (method === 'GET') for (const [k, v] of Object.entries(payload)) url.searchParams.set(k, v);

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        ...(method === 'POST'
          ? {
              body: new URLSearchParams(payload),
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
            }
          : {}),
      });
    } catch (cause) {
      return err({ kind: 'transient', code: 'network' } satisfies AdapterError);
    }

    const body: unknown = await res.json().catch(() => ({}));
    if (!res.ok) return err(classifyGraphError(res.status, body as GraphErrorBody));
    return ok(body);
  };

  return {
    get: (path, params) => call('GET', path, params),
    post: (path, body) => call('POST', path, body),
  };
}
