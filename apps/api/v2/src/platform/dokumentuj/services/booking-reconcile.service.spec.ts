import {
  BookingReconcileService,
  RECONCILE_CANCELLATION_REASON,
} from "@/platform/dokumentuj/services/booking-reconcile.service";
import type { GoogleCalendarService } from "@/modules/cal-unified-calendars/services/google-calendar.service";
import type { PrismaWriteService } from "@/modules/prisma/prisma-write.service";

const A = new Date("2026-12-10T09:00:00.000Z");
const A_END = new Date("2026-12-10T09:30:00.000Z");
const B = new Date("2026-12-11T13:00:00.000Z");
const B_END = new Date("2026-12-11T13:30:00.000Z");
const C = new Date("2026-12-12T08:00:00.000Z");
const C_END = new Date("2026-12-12T08:30:00.000Z");

type Row = {
  id: number;
  uid: string;
  startTime: Date;
  endTime: Date;
  status: string;
  user: { email: string | null };
  _count: { scheduledTriggers: number };
};

type GoogleState =
  | { kind: "present"; start: Date; end: Date; etag?: string }
  | { kind: "absent" }
  | { kind: "error"; message: string };

/** In-memory Booking + BookingReference + a Google calendar that a test can move underneath us. */
function makeService(opts: { row?: Row | null; ownerId?: number; refs?: number; google?: GoogleState } = {}) {
  const state = {
    row: opts.row === undefined ? accepted() : opts.row ? { ...opts.row } : null,
    ownerId: opts.ownerId ?? 7,
    refs: opts.refs ?? 1,
    google: opts.google ?? ({ kind: "present", start: A, end: A_END } as GoogleState),
  };
  const updateMany = jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    const r = state.row;
    const hit =
      r &&
      where.uid === r.uid &&
      where.userId === state.ownerId &&
      String(where.status).toLowerCase() === r.status &&
      (where.startTime as Date).getTime() === r.startTime.getTime();
    if (!hit) return { count: 0 };
    if (data.startTime) r!.startTime = data.startTime as Date;
    if (data.endTime) r!.endTime = data.endTime as Date;
    if (data.status) r!.status = String(data.status).toLowerCase();
    return { count: 1 };
  });
  const findFirst = jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
    state.row && where.uid === state.row.uid && where.userId === state.ownerId ? { ...state.row } : null
  );
  const findMany = jest.fn(async () =>
    Array.from({ length: state.refs }, (_, i) => ({
      uid: i === 0 ? "gev-1" : `gev-${i + 1}`,
      externalCalendarId: "jan@example.cz",
      credential: { key: { access_token: "x" } },
      delegationCredential: null,
    }))
  );
  // Anything else on prisma (create, attendees, e-mail tables, …) must never be touched.
  const prisma = new Proxy(
    { booking: { updateMany, findFirst }, bookingReference: { findMany } },
    {
      get(target, prop: string) {
        if (prop in target) return (target as Record<string, unknown>)[prop];
        throw new Error(`unexpected prisma access: ${prop}`);
      },
    }
  );
  // The Google side is READ-ONLY: only readEventForReference exists; any write method would throw.
  const readEventForReference = jest.fn(async (ref: { uid: string }) => {
    const g = state.google;
    if (g.kind === "error") throw new Error(g.message);
    if (g.kind === "absent") return { state: "absent" as const };
    return {
      state: "present" as const,
      event: {
        id: ref.uid,
        status: "confirmed",
        etag: g.etag ?? '"1"',
        updated: "2026-12-09T08:00:00.000Z",
        start: { dateTime: g.start.toISOString().replace(".000Z", "+00:00") },
        end: { dateTime: g.end.toISOString().replace(".000Z", "+00:00") },
      },
    };
  });
  const google = new Proxy(
    { readEventForReference },
    {
      get(target, prop: string) {
        if (prop in target) return (target as Record<string, unknown>)[prop];
        if (prop === "then") return undefined;
        throw new Error(`unexpected Google access: ${prop}`);
      },
    }
  ) as unknown as GoogleCalendarService;
  const dbWrite = { prisma } as unknown as PrismaWriteService;
  return { service: new BookingReconcileService(dbWrite, google), updateMany, readEventForReference, state };
}

function accepted(): Row {
  return {
    id: 1,
    uid: "uid-1",
    startTime: A,
    endTime: A_END,
    status: "accepted",
    user: { email: "jan@example.cz" },
    _count: { scheduledTriggers: 0 },
  };
}

const move = (start: Date, end: Date, expectedStart = A) =>
  ({ userId: 7, uid: "uid-1", change: "moved" as const, expectedStart, start, end });
const remove = (expectedStart = A) => ({ userId: 7, uid: "uid-1", change: "removed" as const, expectedStart });

describe("BookingReconcileService", () => {
  it("moves the booking in place when Google shows the new time", async () => {
    const { service, state, updateMany } = makeService({ google: { kind: "present", start: B, end: B_END } });
    const res = await service.reconcile(move(B, B_END));
    expect(res).toMatchObject({
      outcome: "updated",
      booking: { uid: "uid-1", start: B.toISOString(), end: B_END.toISOString(), status: "accepted" },
      google: { eventId: "gev-1", present: true, start: B.toISOString(), end: B_END.toISOString() },
    });
    expect(state.row!.startTime).toEqual(B);
    expect(Object.keys(updateMany.mock.calls[0][0].data).sort()).toEqual(["endTime", "startTime"]);
  });

  it("A → B → C: a stale observation of B is refused once Google is already at C", async () => {
    // The detector saw A → B, but before its call landed the event moved again to C.
    const { service, state, updateMany } = makeService({ google: { kind: "present", start: C, end: C_END } });
    const stale = await service.reconcile(move(B, B_END));
    expect(stale).toMatchObject({
      outcome: "conflict",
      code: "GOOGLE_STATE_MISMATCH",
      google: { present: true, start: C.toISOString() },
      booking: { start: A.toISOString() },
    });
    expect(updateMany).not.toHaveBeenCalled();
    expect(state.row!.startTime).toEqual(A);
    // The fresh observation A → C goes through, so Cal ends where Google is.
    const fresh = await service.reconcile(move(C, C_END));
    expect(fresh.outcome).toBe("updated");
    expect(state.row!.startTime).toEqual(C);
  });

  it("A → B applied, then B → C: the second call (expected B) follows Google to C", async () => {
    const svc = makeService({ google: { kind: "present", start: B, end: B_END } });
    expect((await svc.service.reconcile(move(B, B_END))).outcome).toBe("updated");
    svc.state.google = { kind: "present", start: C, end: C_END };
    expect((await svc.service.reconcile(move(B, B_END))).outcome).toBe("conflict");      // late duplicate of A → B
    expect((await svc.service.reconcile(move(C, C_END, B))).outcome).toBe("updated");
    expect(svc.state.row!.startTime).toEqual(C);
  });

  it("a retry of an applied move is a noop (Google still agrees)", async () => {
    const { service } = makeService({
      row: { ...accepted(), startTime: B, endTime: B_END },
      google: { kind: "present", start: B, end: B_END },
    });
    expect((await service.reconcile(move(B, B_END))).outcome).toBe("noop");
  });

  it("a stale expectedStart is START_MISMATCH carrying the current booking", async () => {
    const { service, state } = makeService({
      row: { ...accepted(), startTime: C, endTime: C_END },
      google: { kind: "present", start: B, end: B_END },
    });
    const res = await service.reconcile(move(B, B_END));
    expect(res).toMatchObject({ outcome: "conflict", code: "START_MISMATCH", booking: { start: C.toISOString() } });
    expect(state.row!.startTime).toEqual(C);
  });

  it("removed cancels in the database only after Google confirms absence", async () => {
    const { service, state, updateMany } = makeService({ google: { kind: "absent" } });
    const res = await service.reconcile(remove());
    expect(res).toMatchObject({ outcome: "updated", google: { present: false } });
    expect(state.row!.status).toBe("cancelled");
    expect(updateMany.mock.calls[0][0].data.cancellationReason).toBe(RECONCILE_CANCELLATION_REASON);
  });

  it("removed while the event still exists in Google is refused", async () => {
    const { service, state, updateMany } = makeService({ google: { kind: "present", start: A, end: A_END } });
    const res = await service.reconcile(remove());
    expect(res).toMatchObject({ outcome: "conflict", code: "GOOGLE_STATE_MISMATCH", google: { present: true } });
    expect(updateMany).not.toHaveBeenCalled();
    expect(state.row!.status).toBe("accepted");
  });

  it("a FAILED Google read is never taken as absence", async () => {
    const { service, state, updateMany } = makeService({ google: { kind: "error", message: "quota" } });
    expect(await service.reconcile(remove())).toEqual({ outcome: "google_read_failed" });
    expect(await service.reconcile(move(B, B_END))).toEqual({ outcome: "google_read_failed" });
    expect(updateMany).not.toHaveBeenCalled();
    expect(state.row!.status).toBe("accepted");
  });

  it("removed on an already cancelled booking is a noop", async () => {
    const { service } = makeService({ row: { ...accepted(), status: "cancelled" }, google: { kind: "absent" } });
    expect((await service.reconcile(remove())).outcome).toBe("noop");
  });

  it("moved on a cancelled booking is NOT_ACTIVE", async () => {
    const { service } = makeService({
      row: { ...accepted(), status: "cancelled" },
      google: { kind: "present", start: B, end: B_END },
    });
    expect(await service.reconcile(move(B, B_END))).toMatchObject({ outcome: "conflict", code: "NOT_ACTIVE" });
  });

  it("a booking without (or with several) Google references is refused before any read", async () => {
    for (const [refs, code] of [
      [0, "NO_GOOGLE_REFERENCE"],
      [2, "AMBIGUOUS_GOOGLE_REFERENCE"],
    ] as const) {
      const { service, readEventForReference, updateMany } = makeService({ refs, google: { kind: "absent" } });
      expect(await service.reconcile(remove())).toMatchObject({ outcome: "conflict", code });
      expect(readEventForReference).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
    }
  });

  it("a googleEventId that is not the booking's event is refused", async () => {
    const { service, updateMany } = makeService({ google: { kind: "absent" } });
    const res = await service.reconcile({ ...remove(), googleEventId: "someone-elses-event" });
    expect(res).toMatchObject({ outcome: "conflict", code: "GOOGLE_EVENT_MISMATCH" });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("an etag change alone (title edited) does not block a move Google agrees with", async () => {
    const { service } = makeService({ google: { kind: "present", start: B, end: B_END, etag: '"999"' } });
    expect((await service.reconcile(move(B, B_END))).outcome).toBe("updated");
  });

  it("someone else's booking looks exactly like a missing one, and Google is not even read", async () => {
    const { service, state, readEventForReference } = makeService({ ownerId: 99, google: { kind: "absent" } });
    expect(await service.reconcile(remove())).toEqual({ outcome: "not_found" });
    expect(readEventForReference).not.toHaveBeenCalled();
    expect(state.row!.status).toBe("accepted");
  });

  it("scopes every write to the key owner and the expected start", async () => {
    const { service, updateMany } = makeService({ google: { kind: "absent" } });
    await service.reconcile(remove());
    expect(updateMany.mock.calls[0][0].where).toMatchObject({ uid: "uid-1", userId: 7, startTime: A });
  });
});
