/**
 * Fair Drop concurrency stress test.
 *
 * Fires simultaneous requests at the real Express app (over real HTTP, against the real
 * PostgreSQL + Redis from docker compose) and asserts hard invariants:
 *
 *   1. 50 users race for seat A1            -> exactly 1 x 200, 49 x 409, one owner
 *   2. 20 simultaneous confirm double-clicks -> one ticketCode, one CONFIRMED entry
 *   3. confirm + change-seat, same user      -> never CONFIRMED without a seat; confirmed seat never moves
 *   4. confirm vs promoteWaitlist at expiry  -> CONFIRMED xor EXPIRED, never an orphan seat
 *   5. select-seat vs promoteWaitlist        -> a seat is never attached to an EXPIRED entry (orphan seat)
 *   6. pairs + ring of seat swaps            -> no deadlock aborts, nobody loses a seat
 *
 * Run:  npm run test:concurrency        (from apps/api)
 *
 * Needs: PostgreSQL + Redis running (docker compose up -d), migrations applied, DATABASE_URL and
 * REDIS_URL set as for the API (apps/api/.env), and a DB connection pool of at least 4
 * (Prisma's default is 2 x CPU cores + 1). Set CONCURRENCY_ROUNDS=150 for a heavier run.
 *
 * It imports the Express app in-process (NODE_ENV=test: nothing listens, the background worker is
 * off) and talks to it over real HTTP. Scenarios 3b and 5a use row locks held by the test itself to
 * freeze a request at an exact point in its transaction, so those interleavings are forced rather
 * than hoped for; scenarios 4 and 5b release a drop-level lock at expiry +/- a few ms.
 *
 * Every row it creates carries a unique run id and is deleted again afterwards, so it is safe to
 * run against a dev database (a separate database is still cleaner). It refuses to run in
 * production.
 */
import { after, before, describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";

// Must be set before the app module is imported (see before()).
process.env.NODE_ENV = "test";
// Scenario 2 sends 20 confirms from ONE account and every scenario comes from ONE ip, which is
// far above the production rate limits, so lift them for the test process only.
process.env.CONFIRM_ACCOUNT_CAPACITY ??= "100000";
process.env.CONFIRM_IP_CAPACITY ??= "10000000";

if (process.env.NODE_ENV === "production") throw new Error("Refusing to run the stress test in production.");

const ROUNDS = Number(process.env.CONCURRENCY_ROUNDS ?? 40);
const RUN = `cc${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;

type TestUser = { id: string; token: string };
type Api = { status: number; body: any; headers: Headers };

// Loaded dynamically in before() so the env vars above are in place first.
let api: typeof import("../src/index");
let prisma: typeof import("../src/db").prisma;
let redis: typeof import("../src/redis").redis;
let hashToken: typeof import("../src/auth").hashToken;
let SESSION_COOKIE: string;
let seatLayout: typeof import("../src/seats").seatLayout;
let server: Server;
let baseUrl = "";

const createdDrops: string[] = [];
const createdUsers: string[] = [];
let counter = 0;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sleepUntil = (epochMs: number) => sleep(Math.max(0, epochMs - Date.now()));
const jitter = (min: number, max: number) => min + Math.random() * (max - min);
const labelsFor = (capacity: number) => seatLayout(capacity).map((seat) => seat.label);

async function inBatches<T>(items: T[], size: number, run: (item: T, index: number) => Promise<void>) {
  for (let start = 0; start < items.length; start += size) {
    await Promise.all(items.slice(start, start + size).map((item, offset) => run(item, start + offset)));
  }
}

// ---------------------------------------------------------------- fixtures

async function makeUsers(count: number): Promise<TestUser[]> {
  const users = Array.from({ length: count }, () => {
    const n = ++counter;
    return { id: `${RUN}-u${n}`, token: randomBytes(24).toString("base64url") };
  });
  await prisma.user.createMany({ data: users.map((u) => ({ id: u.id, email: `${u.id}@concurrency.test`, name: `Stress ${u.id}`, passwordHash: "not-a-real-hash" })) });
  await prisma.session.createMany({
    data: users.map((u) => ({ id: `${u.id}-session`, userId: u.id, tokenHash: hashToken(u.token), expiresAt: new Date(Date.now() + 3_600_000) })),
  });
  createdUsers.push(...users.map((u) => u.id));
  return users;
}

/** A drawn (closed) drop with a seat map, ready for reservations. */
async function makeDrop(capacity: number) {
  const id = `${RUN}-d${++counter}`;
  await prisma.drop.create({
    data: {
      id, title: `Stress drop ${id}`, eventDate: new Date(Date.now() + 86_400_000), capacity, seatMap: true, status: "CLOSED",
      allocationPolicy: "FIRST_COME", limitsEnabled: false, opensAt: new Date(Date.now() - 60_000), closesAt: new Date(Date.now() - 30_000),
      drawCompletedAt: new Date(Date.now() - 30_000), reservationMinutes: 10,
    },
  });
  await prisma.seat.createMany({ data: seatLayout(capacity).map((seat) => ({ ...seat, dropId: id })) });
  createdDrops.push(id);
  return { id, capacity };
}

async function makeEntry(
  dropId: string, user: TestUser,
  opts: { status: "RESERVED" | "CONFIRMED" | "WAITLISTED"; rank: number; expiresAt?: Date; seat?: string },
) {
  const entry = await prisma.entry.create({
    data: {
      dropId, userId: user.id, status: opts.status, rank: opts.rank,
      reservationExpiresAt: opts.status === "WAITLISTED" ? null : opts.expiresAt ?? new Date(Date.now() + 600_000),
      ...(opts.status === "CONFIRMED" ? { confirmedAt: new Date(), ticketCode: `FD-SEED-${user.id}` } : {}),
    },
  });
  if (opts.seat) await prisma.seat.update({ where: { dropId_label: { dropId, label: opts.seat } }, data: { entryId: entry.id } });
  return entry;
}

// ---------------------------------------------------------------- http + db helpers

async function call(user: TestUser, method: "GET" | "POST", path: string, headers: Record<string, string> = {}): Promise<Api> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { cookie: `${SESSION_COOKIE}=${user.token}`, "content-type": "application/json", ...headers },
    body: method === "POST" ? "{}" : undefined,
  });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, headers: res.headers };
}

const confirm = (user: TestUser, dropId: string, headers?: Record<string, string>) => call(user, "POST", `/api/drops/${dropId}/confirm`, headers);
const pick = (user: TestUser, dropId: string, label: string) => call(user, "POST", `/api/drops/${dropId}/seats/${label}`);

const entryOf = (dropId: string, userId: string) =>
  prisma.entry.findUniqueOrThrow({ where: { dropId_userId: { dropId, userId } }, include: { seat: { select: { label: true } } } });
const seatOwner = async (dropId: string, label: string) =>
  (await prisma.seat.findUniqueOrThrow({ where: { dropId_label: { dropId, label } }, select: { entryId: true } })).entryId;

/** Global invariants that must hold for a drop at any instant between requests. */
async function assertInvariants(dropId: string, context: string) {
  const drop = await prisma.drop.findUniqueOrThrow({ where: { id: dropId } });
  const orphanSeats = await prisma.$queryRaw<{ label: string; status: string }[]>`
    SELECT s.label, e.status::text AS status FROM "Seat" s JOIN "Entry" e ON e.id = s."entryId"
    WHERE s."dropId" = ${dropId} AND e.status NOT IN ('RESERVED', 'CONFIRMED')`;
  assert.deepEqual(orphanSeats, [], `${context}: seat attached to an entry that is not RESERVED/CONFIRMED`);
  const confirmedWithoutSeat = await prisma.$queryRaw<{ id: string }[]>`
    SELECT e.id FROM "Entry" e LEFT JOIN "Seat" s ON s."entryId" = e.id
    WHERE e."dropId" = ${dropId} AND e.status = 'CONFIRMED' AND s.id IS NULL`;
  assert.deepEqual(confirmedWithoutSeat, [], `${context}: CONFIRMED entry without a seat`);
  assert.equal(await prisma.entry.count({ where: { dropId, status: "CONFIRMED", OR: [{ ticketCode: null }, { confirmedAt: null }] } }), 0, `${context}: CONFIRMED entry missing ticketCode/confirmedAt`);
  const active = await prisma.entry.count({ where: { dropId, status: { in: ["RESERVED", "CONFIRMED"] } } });
  assert.ok(active <= drop.capacity, `${context}: confirmed + reserved (${active}) exceeds capacity (${drop.capacity})`);
}


/**
 * Holds row locks from inside the test until released. A request that needs one of those rows
 * parks inside its own transaction, which lets a test place another operation at an exact point
 * of the interleaving (or release everything at an exact millisecond) instead of hoping that
 * random timing lands there.
 */
async function holdLocks(acquire: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let locked!: () => void;
  const ready = new Promise<void>((resolve) => { locked = resolve; });
  const done = prisma.$transaction(async (tx) => {
    await acquire(tx);
    locked();
    await gate;
  }, { timeout: 60_000, maxWait: 10_000 });
  await Promise.race([ready, done]);
  return { release: async () => { release(); await done; } };
}
const holdSeatLocks = (dropId: string, labels: string[]) =>
  holdLocks((tx) => tx.$queryRaw`SELECT id FROM "Seat" WHERE "dropId" = ${dropId} AND label = ANY(${labels}::text[]) ORDER BY label FOR UPDATE`);
const holdDropLock = (dropId: string) =>
  holdLocks((tx) => tx.$queryRaw`SELECT id FROM "Drop" WHERE id = ${dropId} FOR UPDATE`);

// ---------------------------------------------------------------- suite

describe("Fair Drop concurrency invariants", { timeout: 300_000 }, () => {
  before(async () => {
    api = await import("../src/index");
    ({ prisma } = await import("../src/db"));
    ({ redis } = await import("../src/redis"));
    ({ hashToken, SESSION_COOKIE } = await import("../src/auth"));
    ({ seatLayout } = await import("../src/seats"));
    server = createServer(api.app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    try {
      if (createdDrops.length) await prisma.drop.deleteMany({ where: { id: { in: createdDrops } } });
      if (createdUsers.length) await prisma.user.deleteMany({ where: { id: { in: createdUsers } } });
    } finally {
      server?.closeAllConnections?.();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      await Promise.allSettled([prisma?.$disconnect(), redis?.quit()]);
    }
  });

  test("1. 50 users racing for the same seat (A1): exactly one wins", async () => {
    const drop = await makeDrop(60);
    const users = await makeUsers(50);
    const entries = await Promise.all(users.map((user, i) => makeEntry(drop.id, user, { status: "RESERVED", rank: i + 1 })));

    const results = await Promise.all(users.map((user) => pick(user, drop.id, "A1")));

    const winners = results.flatMap((r, i) => (r.status === 200 ? [i] : []));
    const losers = results.filter((r) => r.status === 409);
    assert.equal(winners.length, 1, `expected exactly 1 winner, got ${winners.length}`);
    assert.equal(losers.length, 49, "expected 49 x 409 Conflict");
    assert.ok(losers.every((r) => r.body?.taken === true), "every loser should be told the seat was taken");
    assert.equal(results.filter((r) => r.status >= 500 || r.status === 429).length, 0, "no 5xx / 429 allowed");

    assert.equal(await seatOwner(drop.id, "A1"), entries[winners[0]].id, "A1 must belong to the winner");
    assert.equal(await prisma.seat.count({ where: { dropId: drop.id, entryId: { not: null } } }), 1, "exactly one seat is owned");
    await assertInvariants(drop.id, "scenario 1");
  });

  test("2a. 20 simultaneous confirm double-clicks (no key): one ticketCode, one CONFIRMED", async () => {
    const drop = await makeDrop(5);
    const [user] = await makeUsers(1);
    await makeEntry(drop.id, user, { status: "RESERVED", rank: 1, seat: "A1" });

    const results = await Promise.all(Array.from({ length: 20 }, () => confirm(user, drop.id)));

    assert.deepEqual([...new Set(results.map((r) => r.status))], [200], "every double-click must be 200 OK");
    const tickets = new Set(results.map((r) => r.body.entry.ticketCode));
    assert.equal(tickets.size, 1, `expected one ticketCode, got ${[...tickets].join(", ")}`);
    assert.equal(new Set(results.map((r) => r.body.entry.confirmedAt)).size, 1, "confirmedAt must not be rewritten");
    const [ticket] = [...tickets];
    assert.match(ticket, /^FD-/);

    const row = await entryOf(drop.id, user.id);
    assert.equal(row.status, "CONFIRMED");
    assert.equal(row.ticketCode, ticket, "the stored ticket is the one every response returned");
    assert.equal(row.seat?.label, "A1");
    assert.equal(await prisma.entry.count({ where: { dropId: drop.id, status: "CONFIRMED" } }), 1, "confirmed count must be 1");
    await assertInvariants(drop.id, "scenario 2a");
  });

  test("2b. Idempotency-Key: concurrent + retried confirms replay the same ticket and 200", async () => {
    const drop = await makeDrop(5);
    const [user, other] = await makeUsers(2);
    await makeEntry(drop.id, user, { status: "RESERVED", rank: 1, seat: "A1" });
    await makeEntry(drop.id, other, { status: "RESERVED", rank: 2, seat: "A2" });
    const key = `stress-${randomBytes(8).toString("hex")}`;

    const burst = await Promise.all(Array.from({ length: 20 }, () => confirm(user, drop.id, { "Idempotency-Key": key })));
    assert.deepEqual([...new Set(burst.map((r) => r.status))], [200]);
    const tickets = new Set(burst.map((r) => r.body.entry.ticketCode));
    assert.equal(tickets.size, 1, "same key -> same ticket");
    const [ticket] = [...tickets];

    const retry = await confirm(user, drop.id, { "Idempotency-Key": key });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.entry.ticketCode, ticket);
    assert.equal(retry.headers.get("idempotent-replayed"), "true", "a retry is served from the idempotency cache");

    const newKey = await confirm(user, drop.id, { "Idempotency-Key": `other-${randomBytes(8).toString("hex")}` });
    assert.equal(newKey.status, 200);
    assert.equal(newKey.body.entry.ticketCode, ticket, "even a fresh key can never mint a second ticket");

    const bad = await confirm(user, drop.id, { "Idempotency-Key": "short" });
    assert.equal(bad.status, 400, "malformed keys are rejected");

    const theirs = await confirm(other, drop.id, { "Idempotency-Key": key });
    assert.equal(theirs.status, 200);
    assert.notEqual(theirs.body.entry.ticketCode, ticket, "keys are scoped per user: no cross-user replay");
    assert.notEqual(theirs.headers.get("idempotent-replayed"), "true");

    assert.equal(await prisma.entry.count({ where: { dropId: drop.id, status: "CONFIRMED" } }), 2, "one confirmation per user");
    assert.equal((await entryOf(drop.id, user.id)).ticketCode, ticket);
    await assertInvariants(drop.id, "scenario 2b");
  });

  test("3a. confirm + change seat at the same instant (randomised): never CONFIRMED without a seat", async (t: TestContext) => {
    const drop = await makeDrop(2 * ROUNDS);
    const labels = labelsFor(drop.capacity);
    const users = await makeUsers(ROUNDS);
    const outcome = { seatChangedFirst: 0, confirmedFirst: 0 };

    await inBatches(users, 10, async (user, i) => {
      const [from, to] = [labels[2 * i], labels[2 * i + 1]];
      await makeEntry(drop.id, user, { status: "RESERVED", rank: i + 1, seat: from });
      const [confirmRes, seatRes] = await Promise.all([
        sleep(jitter(0, 3)).then(() => confirm(user, drop.id)),
        sleep(jitter(0, 3)).then(() => pick(user, drop.id, to)),
      ]);

      assert.equal(confirmRes.status, 200, `round ${i}: confirm must succeed in either order`);
      assert.ok([200, 409].includes(seatRes.status), `round ${i}: seat change must be 200 or 409, got ${seatRes.status}`);
      const row = await entryOf(drop.id, user.id);
      assert.equal(row.status, "CONFIRMED");
      assert.ok(row.seat, `round ${i}: CONFIRMED entry has seat === null`);
      assert.ok(row.ticketCode);
      if (seatRes.status === 200) {
        outcome.seatChangedFirst++;
        assert.equal(row.seat.label, to, `round ${i}: seat change was applied before confirm`);
        assert.equal(await seatOwner(drop.id, from), null, `round ${i}: old seat must be freed`);
      } else {
        outcome.confirmedFirst++;
        assert.equal(row.seat.label, from, `round ${i}: rejected change must leave the confirmed seat untouched`);
        assert.equal(await seatOwner(drop.id, to), null, `round ${i}: rejected change must not leak the target seat`);
      }
    });

    t.diagnostic(`orderings exercised: ${JSON.stringify(outcome)}`);
    await assertInvariants(drop.id, "scenario 3a");
  });

  test("3b. confirm while a seat change is in flight (forced interleaving): the confirmed seat never moves afterwards", async () => {
    for (let round = 0; round < 3; round++) {
      const drop = await makeDrop(4);
      const [user] = await makeUsers(1);
      await makeEntry(drop.id, user, { status: "RESERVED", rank: 1, seat: "A1" });

      const hold = await holdSeatLocks(drop.id, ["A2"]);      // freeze the seat change just before it takes A2
      const pickP = pick(user, drop.id, "A2");
      await sleep(150);
      const confirmP = confirm(user, drop.id);               // confirm arrives while the change is mid-flight
      const early = await Promise.race([confirmP, sleep(400).then(() => null)]);
      const seatWhenConfirmReturned = early ? (await entryOf(drop.id, user.id)).seat?.label : undefined;
      await hold.release();
      const [pickRes, confirmRes] = await Promise.all([pickP, confirmP]);

      const row = await entryOf(drop.id, user.id);
      assert.equal(confirmRes.status, 200);
      assert.equal(row.status, "CONFIRMED");
      assert.ok(row.seat, `round ${round}: CONFIRMED entry has seat === null`);
      if (early) {
        // Confirm already answered 200 with the user on A1, so the in-flight change must now lose.
        assert.equal(row.seat.label, seatWhenConfirmReturned, `round ${round}: seat moved from ${seatWhenConfirmReturned} to ${row.seat.label} AFTER the ticket was confirmed`);
        assert.equal(pickRes.status, 409);
      } else {
        // Confirm queued behind the seat change (entry lock), so it confirms the new seat.
        assert.equal(pickRes.status, 200);
        assert.equal(row.seat.label, "A2");
      }
      await assertInvariants(drop.id, `scenario 3b round ${round}`);
    }
  });

  test("4. confirm vs promoteWaitlist at the exact expiry boundary", async (t: TestContext) => {
    const rounds = Array.from({ length: ROUNDS }, (_, i) => i);
    const outcome = { confirmed: 0, expired: 0 };

    // One gated round at a time: each parks a lock holder + 2 requests, so this needs only a 4-connection pool.
    await inBatches(rounds, 1, async (round) => {
      const drop = await makeDrop(2); // seats A1, A2
      const [holder, filler, waiter] = await makeUsers(3);
      const held = await makeEntry(drop.id, holder, { status: "RESERVED", rank: 1, seat: "A1" });
      await makeEntry(drop.id, filler, { status: "CONFIRMED", rank: 2, seat: "A2" });
      const waiting = await makeEntry(drop.id, waiter, { status: "WAITLISTED", rank: 3 });

      // Park confirm and a promotion inside Postgres on the drop lock, then let them all go at
      // expiry + delta. Sweeping delta from before to after the boundary puts confirm's and
      // promoteWaitlist's clock reads on both sides of it across the rounds.
      const gate = await holdDropLock(drop.id);
      // Postgres wakes lock waiters in arrival order, so alternate who queues first: confirm ahead of
      // the promotions (it checks the clock first) and promotions ahead of confirm (they do).
      const promote = () => api.promoteWaitlist(drop.id);
      let confirmP: Promise<Api>;
      let promoteP: Promise<unknown>;
      if (round % 2 === 0) { confirmP = confirm(holder, drop.id); await sleep(40); promoteP = promote(); }
      else { promoteP = promote(); await sleep(15); confirmP = confirm(holder, drop.id); }
      await sleep(60); // both are now parked inside Postgres, neither has read the clock or the entry yet
      const expiresAt = Date.now() + 150; // set the expiry only now, so slow setup can never make us late
      await prisma.entry.update({ where: { id: held.id }, data: { reservationExpiresAt: new Date(expiresAt) } });
      await sleepUntil(expiresAt - 45 + 55 * (round / rounds.length) + jitter(-1, 1));
      await gate.release();
      const [confirmRes] = await Promise.all([confirmP, promoteP]);
      await sleep(100); // let confirm's own fire-and-forget promotion finish
      await api.promoteWaitlist(drop.id);

      const entry = await prisma.entry.findUniqueOrThrow({ where: { id: held.id }, include: { seat: true } });
      const promoted = await prisma.entry.findUniqueOrThrow({ where: { id: waiting.id } });
      assert.ok(entry.status === "CONFIRMED" || entry.status === "EXPIRED", `round ${round}: ended ${entry.status}`);

      if (entry.status === "CONFIRMED") {
        outcome.confirmed++;
        assert.equal(confirmRes.status, 200, `round ${round}: CONFIRMED entry must have answered 200`);
        assert.equal(entry.seat?.label, "A1", `round ${round}: confirmed entry lost its seat`);
        assert.ok(entry.ticketCode);
        assert.equal(promoted.status, "WAITLISTED", `round ${round}: the seat is confirmed, nobody can be promoted into it`);
      } else {
        outcome.expired++;
        assert.equal(confirmRes.status, 409, `round ${round}: EXPIRED entry must have answered 409`);
        assert.equal(entry.ticketCode, null, `round ${round}: EXPIRED entry has a ticket`);
        assert.equal(entry.seat, null, `round ${round}: EXPIRED entry still holds a seat`);
        assert.equal(await seatOwner(drop.id, "A1"), null, `round ${round}: expired seat must be freed`);
        assert.equal(promoted.status, "RESERVED", `round ${round}: waitlisted user must be promoted`);
      }
      await assertInvariants(drop.id, `scenario 4 round ${round}`);
    });

    t.diagnostic(`boundary outcomes: ${JSON.stringify(outcome)}`);
    assert.ok(outcome.confirmed > 0 && outcome.expired > 0, `the sweep must exercise both sides of the boundary: ${JSON.stringify(outcome)}`);
  });

  test("5a. seat pick frozen mid-flight while the hold expires (forced interleaving): no orphan seat", async () => {
    for (let round = 0; round < 3; round++) {
      const drop = await makeDrop(2);
      const [holder, filler, waiter] = await makeUsers(3);
      const expiresAt = Date.now() + 700;
      const held = await makeEntry(drop.id, holder, { status: "RESERVED", rank: 1, expiresAt: new Date(expiresAt) }); // no seat yet
      await makeEntry(drop.id, filler, { status: "CONFIRMED", rank: 2, seat: "A2" });
      const waiting = await makeEntry(drop.id, waiter, { status: "WAITLISTED", rank: 3 });

      const hold = await holdSeatLocks(drop.id, ["A1"]);
      const pickP = pick(holder, drop.id, "A1");   // passes the expiry check, then freezes on A1's row lock
      await sleep(150);
      await sleepUntil(expiresAt + 30);            // the hold is now past its expiry
      const promoteP = api.promoteWaitlist(drop.id);
      await sleep(150);
      await hold.release();
      const [pickRes] = await Promise.all([pickP, promoteP]);

      // Inspect immediately: another promoteWaitlist run would hide an orphan by freeing it.
      const entry = await prisma.entry.findUniqueOrThrow({ where: { id: held.id }, include: { seat: true } });
      assert.equal(entry.status, "EXPIRED", `round ${round}: the hold was past expiry and promoteWaitlist ran`);
      assert.equal(entry.seat, null, `round ${round}: ORPHAN SEAT - ${entry.seat?.label} is attached to an EXPIRED entry (pick answered ${pickRes.status})`);
      assert.equal(await seatOwner(drop.id, "A1"), null);
      assert.equal((await prisma.entry.findUniqueOrThrow({ where: { id: waiting.id } })).status, "RESERVED", `round ${round}: waitlisted user must be promoted`);
      await assertInvariants(drop.id, `scenario 5a round ${round}`);
    }
  });

  test("5b. select-seat vs promoteWaitlist around expiry (lock-gated sweep): no seat on an EXPIRED entry", async (t: TestContext) => {
    const rounds = Array.from({ length: ROUNDS }, (_, i) => i);
    const outcome = { seatGranted: 0, seatRefused: 0 };

    await inBatches(rounds, 1, async (round) => {
      const drop = await makeDrop(2);
      const [holder, filler, waiter] = await makeUsers(3);
      const held = await makeEntry(drop.id, holder, { status: "RESERVED", rank: 1 });
      await makeEntry(drop.id, filler, { status: "CONFIRMED", rank: 2, seat: "A2" });
      await makeEntry(drop.id, waiter, { status: "WAITLISTED", rank: 3 });

      const gate = await holdDropLock(drop.id);
      let pickP: Promise<Api>;
      let promoteP: Promise<unknown>;
      if (round % 2 === 0) { pickP = pick(holder, drop.id, "A1"); await sleep(40); promoteP = api.promoteWaitlist(drop.id); }
      else { promoteP = api.promoteWaitlist(drop.id); await sleep(15); pickP = pick(holder, drop.id, "A1"); }
      await sleep(60);
      const expiresAt = Date.now() + 150;
      await prisma.entry.update({ where: { id: held.id }, data: { reservationExpiresAt: new Date(expiresAt) } });
      await sleepUntil(expiresAt - 45 + 55 * (round / rounds.length) + jitter(-1, 1));
      await gate.release();
      const [pickRes] = await Promise.all([pickP, promoteP]);

      // Inspect immediately: another promoteWaitlist run would hide an orphan by freeing it.
      const entry = await prisma.entry.findUniqueOrThrow({ where: { id: held.id }, include: { seat: true } });
      assert.ok(["RESERVED", "EXPIRED"].includes(entry.status), `round ${round}: unexpected ${entry.status}`);
      if (entry.status === "EXPIRED") assert.equal(entry.seat, null, `round ${round}: ORPHAN SEAT - ${entry.seat?.label} is attached to an EXPIRED entry`);
      if (pickRes.status === 200) outcome.seatGranted++; else outcome.seatRefused++;
      if (pickRes.status !== 200) {
        assert.equal(pickRes.status, 409, `round ${round}: refused pick must be 409`);
        assert.equal(await seatOwner(drop.id, "A1"), null, `round ${round}: refused pick must not hold the seat`);
      }
      await assertInvariants(drop.id, `scenario 5b round ${round}`);
    });

    t.diagnostic(`seat pick outcomes: ${JSON.stringify(outcome)}`);
  });

  test("6. simultaneous seat swaps (pairs, then a ring): no deadlock aborts, nobody loses a seat", async () => {
    const pairs = 4;
    const ring = 6;
    const drop = await makeDrop(2 * pairs + ring + 4);
    const labels = labelsFor(drop.capacity);
    const users = await makeUsers(2 * pairs + ring);
    const entries = await Promise.all(users.map((user, i) => makeEntry(drop.id, user, { status: "RESERVED", rank: i + 1, seat: labels[i] })));

    // Pairs: A asks for B's seat while B asks for A's. Ring: everyone asks for their neighbour's.
    // Nobody can have the seat they want, so everyone must get a clean "seat taken" answer.
    // Row locks taken in opposite orders would instead end in a Postgres deadlock abort, which is
    // answered differently (no `taken: true`). All swappers are parked on their seats and released
    // together so every transaction is in flight at the same moment.
    const groups = [
      users.slice(0, 2 * pairs).map((_, i) => ({ user: users[i], own: labels[i], want: labels[i ^ 1] })),
      users.slice(2 * pairs).map((_, k) => ({ user: users[2 * pairs + k], own: labels[2 * pairs + k], want: labels[2 * pairs + ((k + 1) % ring)] })),
    ];
    for (const [g, group] of groups.entries()) {
      const gate = await holdSeatLocks(drop.id, group.flatMap((m) => [m.own, m.want]));
      const inFlight = Promise.all(group.map((m) => pick(m.user, drop.id, m.want)));
      await sleep(250);
      await gate.release();
      for (const [i, r] of (await inFlight).entries()) {
        assert.equal(r.status, 409, `group ${g} swap ${i}: got ${r.status} ${JSON.stringify(r.body)}`);
        assert.equal(r.body?.taken, true, `group ${g} swap ${i}: expected a clean seat-taken answer (deadlock abort?), got ${JSON.stringify(r.body)}`);
      }
    }
    for (const [i, entry] of entries.entries()) assert.equal(await seatOwner(drop.id, labels[i]), entry.id, `seat ${labels[i]} changed hands`);
    await assertInvariants(drop.id, "scenario 6");
  });
});
