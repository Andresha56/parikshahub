import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../lib/env';
import { traceId } from '../../lib/trace';

const base = () => env('GATEWAY_URL', 'http://127.0.0.1:4100');

async function call(path: string, body?: object) {
  const r = await fetch(base() + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-trace-id': traceId() ?? '' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
}

export const gateway = {
  createOrder: (orderId: string, amount: number, callbackUrl: string) => call('/orders', { orderId, amount, callbackUrl }),
  status: (orderId: string) => call(`/orders/${orderId}`),
  cancel: (orderId: string) => call(`/orders/${orderId}/cancel`, {}),
  refund: (paymentId: string, amount: number, idempotencyKey: string) => call('/refunds', { paymentId, amount, idempotencyKey }),
};

export function verifyGatewaySignature(raw: Buffer | undefined, sig: string | undefined) {
  if (!raw || !sig) return false;
  const want = Buffer.from(createHmac('sha256', env('GATEWAY_SECRET', 'gw-dev-secret')).update(raw).digest('hex'));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}
