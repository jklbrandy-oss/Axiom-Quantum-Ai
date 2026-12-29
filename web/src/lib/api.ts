// Fetch wrapper for the AXIOM QUANTUM AI REST API (same-origin /api).
export type Json = Record<string, any>;

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function parse(res: Response): Promise<any> {
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const message = body?.error?.message || `${res.status} ${res.statusText}`;
    throw new ApiError(message, res.status, body?.error?.code || 'REQUEST_FAILED');
  }
  return body;
}

export async function apiGet<T = any>(path: string): Promise<T> {
  const res = await fetch(`/api${path}`, { headers: { Accept: 'application/json' } });
  return (await parse(res)) as T;
}

export async function apiSend<T = any>(
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown
): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await parse(res)) as T;
}

export const apiPost = <T = any>(path: string, body?: unknown) => apiSend<T>('POST', path, body);
export const apiPatch = <T = any>(path: string, body?: unknown) => apiSend<T>('PATCH', path, body);
