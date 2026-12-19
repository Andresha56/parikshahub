import { useEffect, useState } from 'react';
import { api, openFile, session, setSession } from './api';

// Three areas, picked by the URL hash: #/verify?t=... (public QR check), candidate portal, staff dashboard.
export function App() {
  const [s, setS] = useState(session());
  const [hash, setHash] = useState(location.hash);
  useEffect(() => { const f = () => setHash(location.hash); addEventListener('hashchange', f); return () => removeEventListener('hashchange', f); }, []);
  const logout = () => { setSession(null); setS(null); };

  return (
    <>
      <header>
        <strong>ParikshaHub</strong>
        <a href="#/">Home</a>
        <a href="#/verify">Check an admit card</a>
        <span style={{ flex: 1 }} />
        {s && <><span>{s.role}</span><button onClick={logout}>Sign out</button></>}
      </header>
      <main>
        {hash.startsWith('#/verify') ? <Verify /> : !s ? <Login onLogin={setS} /> : s.role === 'candidate' ? <Candidate applicantId={s.applicantId!} /> : <Staff role={s.role} />}
      </main>
    </>
  );
}

function Login({ onLogin }: { onLogin: (s: any) => void }) {
  const [mode, setMode] = useState<'candidate' | 'register' | 'staff'>('candidate');
  const [f, setF] = useState<Record<string, string>>({ role: 'admin', prefs: '1,2,3' });
  const [err, setErr] = useState('');
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  const done = (body: any) => { setSession(body); onLogin(body); };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    if (mode === 'register') {
      const r = await api('applicant', '/applicants', { method: 'POST', body: {
        name: f.name, dob: f.dob, phone: f.phone, districtPrefs: (f.prefs ?? '').split(',').map(Number),
        needsGroundFloor: f.gf === 'on', needsScribe: f.scribe === 'on',
      } });
      if (r.status !== 201) return setErr(JSON.stringify(r.body));
      alert(`Registered. Your application number is ${r.body.appNo}.`);
      return done({ role: 'candidate', token: r.body.token, applicantId: r.body.applicantId });
    }
    const r = await api('applicant', '/auth/login', { method: 'POST', body: mode === 'staff' ? { role: f.role, password: f.password } : { appNo: f.appNo, dob: f.dob } });
    if (r.status !== 200) return setErr(r.body.error ?? 'sign-in failed');
    done(r.body);
  }

  return (
    <section>
      <h2>Sign in</h2>
      <p>
        {(['candidate', 'register', 'staff'] as const).map((m) => (
          <button key={m} disabled={mode === m} onClick={() => setMode(m)}>{{ candidate: 'Candidate', register: 'New application', staff: 'Staff' }[m]}</button>
        ))}
      </p>
      <form onSubmit={submit}>
        {mode === 'candidate' && <>
          <label>Application number <input required value={f.appNo ?? ''} onChange={set('appNo')} /></label>
          <label>Date of birth <input required type="date" value={f.dob ?? ''} onChange={set('dob')} /></label>
        </>}
        {mode === 'register' && <>
          <label>Name <input required value={f.name ?? ''} onChange={set('name')} /></label>
          <label>Date of birth <input required type="date" value={f.dob ?? ''} onChange={set('dob')} /></label>
          <label>Phone (10 digits) <input required pattern="\d{10}" value={f.phone ?? ''} onChange={set('phone')} /></label>
          <label>Three preferred districts (1–30, comma separated) <input required value={f.prefs} onChange={set('prefs')} /></label>
          <label><input type="checkbox" onChange={(e) => setF({ ...f, gf: e.target.checked ? 'on' : '' })} /> I need a ground-floor seat</label>
          <label><input type="checkbox" onChange={(e) => setF({ ...f, scribe: e.target.checked ? 'on' : '' })} /> I need a scribe</label>
        </>}
        {mode === 'staff' && <>
          <label>Role <select value={f.role} onChange={set('role')}>{['admin', 'finance', 'controller', 'expert', 'scanner'].map((r) => <option key={r}>{r}</option>)}</select></label>
          <label>Password <input required type="password" value={f.password ?? ''} onChange={set('password')} /></label>
          <p className="muted">Demo staff password: set by STAFF_PASSWORD (default "demo").</p>
        </>}
        <button type="submit">{mode === 'register' ? 'Apply' : 'Sign in'}</button>
        {err && <p className="bad">{err}</p>}
      </form>
    </section>
  );
}

// Re-fetches every few seconds so a candidate sees fee, seat, card and result arrive.
function useLive<T>(load: () => Promise<T>, ms = 4000): [T | undefined, () => void] {
  const [v, setV] = useState<T>();
  const refresh = () => { load().then(setV); };
  useEffect(() => { refresh(); const t = setInterval(refresh, ms); return () => clearInterval(t); }, []);
  return [v, refresh];
}

function Candidate({ applicantId }: { applicantId: string }) {
  const [d, refresh] = useLive(async () => {
    const [me, seat, card, result, objections] = await Promise.all([
      api('applicant', '/applicants/me'), api('allocation', '/allocation/me'), api('admitcard', '/admitcards/me'),
      api('results', '/results/me'), api('scoring', '/objections/me'),
    ]);
    return { me: me.body, seat, card: card.body, result, objections: objections.body };
  });
  const [msg, setMsg] = useState('');
  if (!d) return <p>Loading…</p>;

  async function payFee() {
    const r = await api('payments', `/fees/${applicantId}/order`, { method: 'POST' });
    if (r.body.status === 'PAID') return setMsg('Fee already paid.');
    if (!r.body.payUrl) return setMsg(r.body.error ?? 'try again');
    await api('gateway', new URL(r.body.payUrl).pathname, { method: 'POST', body: {} }); // the simulated gateway's pay page
    setMsg('Payment sent to the gateway; confirmation arrives in a few seconds.');
    refresh();
  }

  return (
    <>
      <section>
        <h2>{d.me.name} — application {d.me.appNo}</h2>
        <p>Fee: {d.me.feeStatus === 'WAIVED' ? 'waived' : d.me.feeStatus === 'PAID' ? <span className="ok">paid</span> : <><span className="bad">not paid</span> <button onClick={payFee}>Pay ₹500</button></>}</p>
        {msg && <p className="muted">{msg}</p>}
      </section>
      <section>
        <h2>Exam centre</h2>
        {d.seat.status === 200 ? <p>{d.seat.body.centre} (district {d.seat.body.district}), shift {d.seat.body.shift}, seat {d.seat.body.seatNo}</p> : <p className="muted">No seat yet.</p>}
      </section>
      <section>
        <h2>Admit card</h2>
        {d.card.status === 'READY' && <p>Version {d.card.cardVersion} is ready. <button onClick={() => openFile('admitcard', '/admitcards/me/pdf')}>Download PDF</button></p>}
        {(d.card.status === 'QUEUED' || d.card.status === 'REGENERATING') && <p>Being generated: {d.card.ahead} cards ahead of yours.</p>}
        {d.card.status === 'NOT_ALLOCATED' && <p className="muted">Appears once you have a seat.</p>}
        {d.card.status === 'WITHDRAWN' && <p className="bad">{d.card.reason}</p>}
      </section>
      <Result result={d.result} />
      <Objections list={d.objections} onFiled={refresh} />
    </>
  );
}

function Result({ result }: { result: { status: number; body: any } }) {
  if (result.status === 425) return <section><h2>Result</h2><p className="muted">Not published yet{result.body.publishesAt ? `: publishes at ${new Date(result.body.publishesAt).toLocaleString()}` : ''}.</p></section>;
  if (result.status !== 200) return <section><h2>Result</h2><p className="muted">{result.body.error}</p></section>;
  const c = result.body.current.result;
  return (
    <section>
      <h2>Result (revision {result.body.current.revision})</h2>
      <table><tbody>
        <tr><th>Raw marks</th><td>{c.raw}</td></tr>
        <tr><th>Normalised</th><td>{c.normalised}</td></tr>
        <tr><th>Rank</th><td>{c.rank}</td></tr>
        <tr><th>Correct / wrong</th><td>{c.correct} / {c.wrong}</td></tr>
      </tbody></table>
      {result.body.revisions.length > 1 && <>
        <h3>Earlier published revisions</h3>
        {result.body.revisions.slice(0, -1).map((r: any) => <p key={r.revision}>Revision {r.revision} ({r.reason}): {r.result?.raw} raw, rank {r.result?.rank}</p>)}
      </>}
      {c.changes?.length > 0 && <>
        <h3>Why your marks changed</h3>
        <table><thead><tr><th>Question</th><th>Your answer</th><th>Before</th><th>After</th><th>Change</th></tr></thead>
          <tbody>{c.changes.map((x: any) => <tr key={x.question}><td>{x.question}</td><td>{x.yourAnswer}</td><td>{x.before}</td><td>{x.after}</td><td>{x.delta > 0 ? '+' : ''}{x.delta}</td></tr>)}</tbody>
        </table>
      </>}
    </section>
  );
}

function Objections({ list, onFiled }: { list: any[]; onFiled: () => void }) {
  const [q, setQ] = useState('');
  const [claim, setClaim] = useState('');
  async function file(e: React.FormEvent) {
    e.preventDefault();
    const r = await api('scoring', '/objections', { method: 'POST', body: { question: Number(q), claim } });
    if (r.status !== 201 && r.status !== 200) return alert(r.body.error ?? JSON.stringify(r.body));
    const o = await api('payments', `/orders/objection/${r.body.objectionId ?? r.body.id}`, { method: 'POST' });
    if (o.body.payUrl) await api('gateway', new URL(o.body.payUrl).pathname, { method: 'POST', body: {} });
    setQ(''); setClaim(''); onFiled();
  }
  return (
    <section>
      <h2>Objections to the answer key (₹100 each, refunded if upheld)</h2>
      {Array.isArray(list) && list.map((o) => <p key={o.id}>Q{o.question}: {o.status}</p>)}
      <form onSubmit={file}>
        <input required type="number" min={1} max={150} placeholder="Question" value={q} onChange={(e) => setQ(e.target.value)} />{' '}
        <input required placeholder="What is wrong with the key?" size={40} value={claim} onChange={(e) => setClaim(e.target.value)} />{' '}
        <button type="submit">File and pay</button>
      </form>
    </section>
  );
}

// One dashboard for staff; each panel shows only what the signed-in role may read (others show 401).
function Staff({ role }: { role: string }) {
  const [d, refresh] = useLive(async () => {
    const calls = {
      payments: api('payments', '/admin/invariants'),
      allocation: api('allocation', '/admin/allocation/stats'),
      admitcards: api('admitcard', '/admin/admitcards/progress'),
      scanning: api('scanning', '/admin/scan/summary'),
      scoring: api('scoring', '/admin/scoring/status'),
      revisions: api('scoring', '/admin/results/revisions'),
      results: api('results', '/admin/results/status'),
    };
    const out: Record<string, any> = {};
    for (const [k, p] of Object.entries(calls)) out[k] = await p;
    return out;
  }, 5000);
  const [log, setLog] = useState('');
  const act = async (label: string, svc: string, path: string, body: unknown = {}) => {
    const r = await api(svc, path, { method: 'POST', body });
    setLog(`${label}: ${r.status} ${JSON.stringify(r.body)}`);
    refresh();
  };
  const latestFinal = d?.revisions.body?.find?.((r: any) => r.final);

  return (
    <>
      <section>
        <h2>Actions ({role})</h2>
        <button onClick={() => act('Allocation run', 'allocation', '/admin/allocation/runs', { activate: true })}>Run allocation</button>
        <button onClick={() => act('Admit cards', 'admitcard', '/admin/admitcards/runs')}>Generate admit cards</button>
        <button onClick={() => act('Compute results', 'scoring', '/admin/results/compute', { reason: 'computed from dashboard' })}>Compute results</button>
        <button disabled={!latestFinal} onClick={() => act('Publish', 'scoring', '/admin/results/publish', { revision: latestFinal.id, at: new Date(Date.now() + 60_000).toISOString(), reason: 'published from dashboard' })}>
          Publish revision {latestFinal?.id ?? '—'} in 1 minute
        </button>
        {log && <pre>{log}</pre>}
      </section>
      {d && Object.entries(d).map(([k, r]) => (
        <section key={k}>
          <h2>{k} {r.status === 200 ? '' : <span className="muted">({r.status})</span>}</h2>
          {r.body?.ok !== undefined && <p className={r.body.ok ? 'ok' : 'bad'}>{r.body.ok ? 'invariants hold' : 'INVARIANT BROKEN'}</p>}
          <pre>{JSON.stringify(r.body, null, 2)}</pre>
        </section>
      ))}
    </>
  );
}

// Public QR check: what an invigilator sees when scanning an admit card's QR code.
function Verify() {
  const fromHash = new URLSearchParams(location.hash.split('?')[1]).get('t') ?? '';
  const [token, setToken] = useState(fromHash);
  const [r, setR] = useState<any>();
  const check = async () => setR((await api('admitcard', `/verify/${encodeURIComponent(token.split('/verify/').pop()!)}`)).body);
  useEffect(() => { if (fromHash) check(); }, []);
  return (
    <section>
      <h2>Check an admit card</h2>
      <p className="muted">Paste the link or code from the card's QR.</p>
      <input size={60} value={token} onChange={(e) => setToken(e.target.value)} /> <button onClick={check}>Check</button>
      {r && (r.valid
        ? <p className="ok">VALID — {r.name}, centre {r.centre}, shift {r.shift}, card version {r.cardVersion}</p>
        : <p className="bad">INVALID — {r.reason ?? 'not a current admit card'}</p>)}
    </section>
  );
}
