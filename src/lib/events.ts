// The envelope every event travels in. `version` is the shape of `data`.
export type Envelope<T = any> = {
  id: string;
  type: string;
  version: number;
  occurredAt: string;
  traceId?: string | null;
  producer: string;
  data: T;
};

// Upcasters turn an older shape into the one a consumer understands, one step at a time:
// upcasters['applicant.registered'][1] maps v1 -> v2. Consumers see only the latest shape,
// and a newer, unknown version is passed through untouched (consumers read only fields they know).
export const upcasters: Record<string, Record<number, (d: any) => any>> = {};
export const latestVersion: Record<string, number> = {};

export function upcast(e: Envelope): Envelope {
  const steps = upcasters[e.type];
  let { version, data } = e;
  while (steps?.[version]) data = steps[version++](data);
  return { ...e, version, data };
}
