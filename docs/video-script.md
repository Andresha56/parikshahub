# ParikshaHub — video script (≤ 3:00)

About 400 spoken words, roughly 2:50 at a calm pace. **Bold** lines are what you say; the indented notes are what to show.

## Before you record

1. `docker compose up -d --build` and wait about 30 s.
2. Run the whole suite once so there is data and a saved log to show:
   `docker compose run --rm runner npm run scenario -- all --seed 42 | tee /tmp/run.log`
3. Open these, ready to switch between:
   - a terminal
   - the browser at http://localhost:8080
   - `docs/solution.md`, scrolled to the architecture diagram (a Markdown preview renders the Mermaid diagram)
4. Know a candidate login: application number `1` with that candidate's date of birth. Look it up with:
   `docker compose exec -T postgres psql -U pk -d pk_applicant -tAc "select app_no, dob from applicants order by app_no limit 1"`
5. Make the terminal font large and close notifications.

---

## 0:00 – 0:20 · The problem

> Show: the ParikshaHub UI home page.

**"This is ParikshaHub, an exam platform that runs one recruitment exam end to end: application, fee,
seat allocation, admit cards, answer-sheet scanning, scoring, objections, results and notifications.
Last year's exam went wrong in exactly the places this brief lists: double charges, overfilled centres,
a results site that fell over. So I built it around ten invariants that have to hold through retries,
crashes, duplicates and reordering."**

## 0:20 – 0:50 · Architecture

> Show: the diagram in solution.md.

**"There are eight services, each with its own Postgres database and its own workers. They talk only through
events. Every service writes its change and the event announcing it in one transaction, an outbox, and a relay
copies that to Redis Streams. Consumers record every event id, so duplicates are no-ops. Heavy work runs on
BullMQ queues with retries and dead-letter queues. Results are served by a separate read model that needs
nothing but Redis, so it keeps answering even with scoring switched off."**

## 0:50 – 1:20 · Money: charged once

> Show: run it live (time it once beforehand; if it takes longer than ~30 s, show it from /tmp/run.log instead).
> `docker compose run --rm runner npm run scenario -- 1 --seed 7`

**"Scenario one. The gateway times out after charging, then sends the success callback twice, one an hour
late. I move the system clock instead of waiting. The rule I followed: a callback is only a hint, the
gateway's status query is the truth, and an applicant can never have two payable orders. Result: charged
exactly once, and invariant 1 holds across every applicant."**

## 1:20 – 1:50 · Seats and admit cards

> Show: in /tmp/run.log, scroll to scenarios 2, 3 and 4. Point at the checkmarks.

**"Allocation is a pure function, so running it again gives exactly the same seats; the hashes match.
Accessibility needs are placed first. When a centre cancels, scenario three, only that centre's candidates
move, everyone else's seat fingerprint is unchanged, they get a new admit card, and the old card's QR now reads
invalid. In scenario four a card worker kills itself halfway through thirty thousand PDFs, and we still end
with no gaps and no duplicates."**

## 1:50 – 2:25 · Results day

> Show: the browser. Sign in as candidate 1: the seat, the admit card, the result with revision history
> and "why your marks changed". Then open a QR link on the "Check an admit card" page.

**"Here's a candidate. Their seat, their admit card, and their result. Results come in numbered revisions
and are never overwritten. When the answer key was corrected, the candidate sees every published revision
and, question by question, why their marks changed. Scenario twelve publishes a revision at an exact minute.
Nobody sees it a second early, and at that minute it's served with all scoring containers stopped. One
read-model container answers about seventy-eight hundred lookups a second."**

## 2:25 – 2:45 · Notifications and review

> Show: in /tmp/run.log, scenarios 13 and 8.

**"Result SMS go through a vendor limited to a hundred a second that silently drops two percent. We stay under
the limit, notice which messages never got a receipt, and reach those people on WhatsApp, with no one getting
the same message twice. Unreadable answer sheets go to a review queue: everything else keeps scoring, but
results refuse to compute until a person has looked."**

## 2:45 – 3:00 · Close

> Show: the scenario table in solution.md.

**"Fourteen of the eighteen scenarios are automated, plus property tests for the allocation invariants.
Department webhooks and offline attendance are not built; that's documented, along with every decision
and the measured numbers. Thanks for watching."**

---

### If you run long, cut these

- The QR check in the browser segment (5 s).
- The scenario 8 sentence in the notifications segment (8 s).
- "One read-model container answers…" (5 s).
