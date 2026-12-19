import { and, asc, desc, eq, isNull, ne, or, sql } from 'drizzle-orm';
import type { Db } from '../../lib/db';
import { emit, emitMany } from '../../lib/outbox';
import { now } from '../../lib/clock';
import { enqueue, queue } from '../../lib/queue';
import { candidates, keys, results, reviews, revisions, sheets } from './schema';
import { explain, Key, meritOrder, normalise, score, stats } from './marks';

export const SCORE_QUEUE = 'scoring.score';
export const RESULTS_QUEUE = 'scoring.results';

export async function latestKeys(db: Db) {
  const rows = await db.select().from(keys).orderBy(asc(keys.shift), desc(keys.version));
  const byShift = new Map<number, typeof rows[number]>();
  for (const k of rows) if (!byShift.has(k.shift)) byShift.set(k.shift, k);
  return byShift;
}

// Queue every sheet of a shift that is not scored against its latest key, in chunks of 1000.
export async function enqueueRescore(db: Db, shift: number, keyId: number, tag = `k${keyId}`) {
  const ids = (await db.select({ id: sheets.sheetId }).from(sheets)
    .where(and(eq(sheets.shift, shift), ne(sheets.status, 'FLAGGED'), or(isNull(sheets.keyId), ne(sheets.keyId, keyId))))
    .orderBy(sheets.sheetId)).map((r) => r.id);
  const jobs = [];
  for (let i = 0; i < ids.length; i += 1000) {
    jobs.push({ name: SCORE_QUEUE, data: { ids: ids.slice(i, i + 1000) }, opts: { jobId: `${tag}-${i / 1000}`, priority: 10, attempts: 10 } });
  }
  for (let i = 0; i < jobs.length; i += 200) await queue(SCORE_QUEUE).addBulk(jobs.slice(i, i + 200));
  return ids.length;
}

export const enqueueOne = (sheetId: string) => enqueue(SCORE_QUEUE, { ids: [sheetId] }, { jobId: `one-${sheetId}`, priority: 5 });

// Score one sheet against the latest key of its shift. The write happens only if the stored score is
// for a different key AND the key is still the latest one: a slow job holding an older key can never
// overwrite a score made with a newer key, and a retried chunk never scores a sheet twice.
export async function scoreSheet(db: Db, sheetId: string, latest: Map<number, { id: number; entries: Key }>) {
  const [s] = await db.select().from(sheets).where(eq(sheets.sheetId, sheetId));
  if (!s || s.status === 'FLAGGED') return;
  const k = latest.get(s.shift);
  if (!k || s.keyId === k.id) return;
  const [c] = await db.select().from(candidates).where(eq(candidates.appNo, s.appNo));
  const flag = !c ? 'no such candidate' : c.shift !== s.shift ? `sheet is for shift ${s.shift}, candidate sat shift ${c.shift}` : null;
  if (flag) {
    await db.update(sheets).set({ status: 'FLAGGED', flag }).where(eq(sheets.sheetId, sheetId));
    return;
  }
  if (s.answers.includes('?')) {
    await db.transaction(async (tx) => {
      await tx.update(sheets).set({ status: 'FLAGGED', flag: 'unreadable mark: needs review' }).where(eq(sheets.sheetId, sheetId));
      await tx.insert(reviews).values({ sheetId, reason: 'unreadable mark', open: true }).onConflictDoNothing();
    });
    return;
  }
  await db.update(sheets).set({ status: 'SCORED', keyId: k.id, ...score(s.answers, k.entries) })
    .where(and(eq(sheets.sheetId, sheetId), or(isNull(sheets.keyId), ne(sheets.keyId, k.id)),
      sql`${k.id} = (select max(id) from keys where shift = ${s.shift})`));
}

// Invariant 6: results only when every sheet is scored against the latest key, nobody waits for review,
// and (for a publishable revision) every key is FINAL.
export async function readiness(db: Db) {
  const latest = await latestKeys(db);
  const [r] = (await db.execute(sql`select
    count(*) filter (where status = 'RECEIVED')::int unscored,
    count(*) filter (where status = 'SCORED')::int scored,
    count(*) filter (where status = 'FLAGGED')::int flagged,
    (select count(*)::int from reviews where open) open_reviews from sheets`)).rows as any[];
  const shifts = (await db.execute(sql`select distinct shift from sheets where status <> 'FLAGGED'`)).rows.map((x: any) => x.shift as number);
  let stale = 0;
  for (const sh of shifts) {
    const k = latest.get(sh);
    const [{ n }] = (await db.execute(sql`select count(*)::int n from sheets where shift = ${sh} and status <> 'FLAGGED' and key_id is distinct from ${k?.id ?? -1}`)).rows as any[];
    stale += n;
  }
  const reasons = [];
  if (!r.scored) reasons.push('no scored sheets');
  if (r.unscored || stale) reasons.push(`${r.unscored + stale} sheets not scored against the latest key`);
  if (r.open_reviews) reasons.push(`${r.open_reviews} sheets waiting for a person`);
  const missingKeys = shifts.filter((s) => !latest.has(s));
  if (missingKeys.length) reasons.push(`no key for shift ${missingKeys.join(', ')}`);
  const final = shifts.every((s) => latest.get(s)?.kind === 'FINAL');
  return { ready: reasons.length === 0, final, reasons, ...r, stale, latest };
}

// Compute a new revision: per-shift stats, normalisation, merit order, and for each candidate the
// list of questions whose key changed since their previous revision (the "why did my marks change").
export async function computeRevision(db: Db, reason: string) {
  const rd = await readiness(db);
  if (!rd.ready) throw new Error(`not ready: ${rd.reasons.join('; ')}`);
  const rows = await db.select({ s: sheets, dob: candidates.dob, applicantId: candidates.applicantId })
    .from(sheets).innerJoin(candidates, eq(candidates.appNo, sheets.appNo)).where(eq(sheets.status, 'SCORED'));
  const byShift = new Map<number, number[]>();
  for (const r of rows) byShift.set(r.s.shift, [...(byShift.get(r.s.shift) ?? []), r.s.raw!]);
  const shiftStats = Object.fromEntries([...byShift].map(([sh, xs]) => [sh, stats(xs)]));
  const overall = stats(rows.map((r) => r.s.raw!));

  const ranked = rows.map((r) => ({
    applicantId: r.applicantId!, appNo: r.s.appNo, shift: r.s.shift, sheetId: r.s.sheetId, keyId: r.s.keyId!, answers: r.s.answers,
    raw: r.s.raw!, correct: r.s.correct!, wrong: r.s.wrong!, dob: r.dob ?? '9999', normalised: normalise(r.s.raw!, shiftStats[r.s.shift], overall),
  })).sort(meritOrder);

  const allKeys = new Map((await db.select().from(keys)).map((k) => [k.id, k]));
  const [prevRev] = await db.select().from(revisions).orderBy(desc(revisions.id)).limit(1);
  const prev = new Map(prevRev
    ? (await db.select({ applicantId: results.applicantId, keyId: results.keyId, raw: results.raw, normalised: results.normalised, rank: results.rank })
      .from(results).where(eq(results.revision, prevRev.id))).map((p) => [p.applicantId, p]) : []);

  return db.transaction(async (tx) => {
    const keyIds = Object.fromEntries([...rd.latest].map(([sh, k]) => [sh, k.id]));
    const [rev] = await tx.insert(revisions).values({
      reason, final: rd.final, keyIds, stats: { shifts: shiftStats, overall }, candidates: ranked.length, createdAt: now(),
    }).returning();
    for (let i = 0; i < ranked.length; i += 5000) {
      await tx.insert(results).values(ranked.slice(i, i + 5000).map((r, k) => ({
        revision: rev.id, applicantId: r.applicantId, appNo: r.appNo, shift: r.shift, sheetId: r.sheetId, keyId: r.keyId,
        raw: r.raw, correct: r.correct, wrong: r.wrong, normalised: r.normalised, rank: i + k + 1,
      })));
    }
    await emitMany(tx, 'result.candidate_computed', 1, ranked.map((r, i) => {
      const p = prev.get(r.applicantId);
      const changes = p && p.keyId !== r.keyId ? explain(r.answers, allKeys.get(p.keyId)!.entries, allKeys.get(r.keyId)!.entries) : [];
      return {
        revision: rev.id, applicantId: r.applicantId, appNo: r.appNo, shift: r.shift, raw: r.raw, correct: r.correct, wrong: r.wrong,
        normalised: r.normalised, rank: i + 1, keyVersion: allKeys.get(r.keyId)!.version,
        previous: p ? { revision: prevRev!.id, raw: p.raw, normalised: p.normalised, rank: p.rank } : null, changes,
      };
    }));
    await emit(tx, 'result.revision_computed', 1, {
      revision: rev.id, reason, final: rd.final, candidates: ranked.length, keyIds, stats: { shifts: shiftStats, overall },
    });
    return rev;
  });
}


