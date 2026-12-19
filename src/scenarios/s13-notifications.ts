import { Scenario, adminToken, http, urls, waitFor } from './ctx';
import { computeRevision, ensureExam, waitReady } from './s10-scoring';

const t = () => adminToken();
const smsStats = async () => (await http('GET', `${urls.sms}/admin/stats`)).body;
const waStats = async () => (await http('GET', `${urls.whatsapp}/admin/stats`)).body;

export const s13: Scenario = {
  id: 13,
  title: 'Result SMS through a 100/s vendor that silently drops 2%: the unreached are found and reached on WhatsApp, no duplicates',
  async run(ctx) {
    await ensureExam(ctx);
    await waitReady();
    await http('POST', `${urls.sms}/admin/faults`, { dropRate: 0.02, seed: ctx.seed });
    const sms0 = await smsStats();
    const wa0 = await waStats();

    const rev = await computeRevision('re-publication (notification drill)');
    const nowAt = new Date((await http('GET', `${urls.notify}/admin/clock`)).body.now);
    const at = new Date(nowAt.getTime() + 60_000);
    await http('POST', `${urls.scoring}/admin/results/publish`, { revision: rev.id, at: at.toISOString(), reason: 'notification drill' }, t());
    await waitFor('notification service knows every member of the revision', async () => {
      const s = (await http('GET', `${urls.notify}/admin/notify/revision/${rev.id}`, undefined, t())).body;
      return s.members >= rev.candidates ? s : undefined;
    }, 120_000);

    const revStatus = async () => (await http('GET', `${urls.notify}/admin/notify/revision/${rev.id}`, undefined, t())).body;
    const started = Date.now();
    await ctx.advanceClock(61_000); // the announced minute arrives
    const sentAll = await waitFor('every result SMS handed to the vendor', async () => { const s = await revStatus(); return s.sms_sent >= s.members ? s : undefined; }, 600_000);
    const secs = (Date.now() - started) / 1000;
    const sms = await smsStats();
    ctx.check(`${sentAll.sms_sent} result SMS sent in ${secs.toFixed(0)} s (~${Math.round(sentAll.sms_sent / secs)}/s); the vendor's 100/s limit was never exceeded`, sms.rejected429 === sms0.rejected429, sms);

    await new Promise((r) => setTimeout(r, 2000)); // let receipts land
    const confirmed = await revStatus();
    const unconfirmed = confirmed.members - confirmed.sms_delivered;
    await ctx.advanceClock(61_000); // the receipt window passes for the silent drops
    const final = await waitFor('every candidate reached on some channel', async () => { const s = await revStatus(); return s.reached >= s.members ? s : undefined; }, 180_000);
    ctx.check(`invariant 9: all ${final.members} candidates reached`, final.reached === final.members, final);
    ctx.check(`the ${unconfirmed} SMS with no receipt (silent drops, ~2%) were reached on WhatsApp`, final.via_whatsapp === unconfirmed && unconfirmed > 0, { unconfirmed, final });
    const wa = await waStats();
    ctx.check('no one received the same message twice on the same channel', sms.sameMessageTwiceToSamePhone === 0 && wa.sameMessageTwiceToSamePhone === 0, { sms, wa, wa0 });
    await http('POST', `${urls.sms}/admin/faults`, {});
  },
};
