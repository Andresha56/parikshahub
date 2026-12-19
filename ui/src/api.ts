// Tiny API helper: the token lives in sessionStorage; every call goes through /api/<service>.
export type Session = { role: string; token: string; applicantId?: string };
export const session = (): Session | null => JSON.parse(sessionStorage.getItem('session') ?? 'null');
export const setSession = (s: Session | null) => (s ? sessionStorage.setItem('session', JSON.stringify(s)) : sessionStorage.removeItem('session'));

export async function api<T = any>(svc: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const s = session();
  if (s) headers.authorization = `Bearer ${s.token}`;
  if (init.method === 'POST' && path === '/applicants') headers['idempotency-key'] = crypto.randomUUID();
  const r = await fetch(`/api/${svc}${path}`, { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  const text = await r.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body };
}

// Download a protected file (admit card PDF) with the token, then open it.
export async function openFile(svc: string, path: string) {
  const r = await fetch(`/api/${svc}${path}`, { headers: { authorization: `Bearer ${session()?.token}` } });
  window.open(URL.createObjectURL(await r.blob()), '_blank');
}
