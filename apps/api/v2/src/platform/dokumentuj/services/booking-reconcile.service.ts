import { GoogleCalendarService } from "@/modules/cal-unified-calendars/services/google-calendar.service";
import { PrismaWriteService } from "@/modules/prisma/prisma-write.service";
import { Injectable, Logger } from "@nestjs/common";
import { v5 as uuidv5 } from "uuid";

import { GOOGLE_CALENDAR_TYPE } from "@calcom/platform-constants";
import { BookingStatus } from "@calcom/prisma/enums";

/**
 * Dokumentuj fork (leadapp ADR-0081): bring Cal's OWN booking row in line with a change the host has
 * ALREADY made by hand in Google Calendar (event moved, or event deleted).
 *
 * This is deliberately a database-only write. It must never:
 *  - write to Google Calendar (the change is already there — Google is the source of this truth),
 *  - send any e-mail/SMS to attendees or the organizer,
 *  - create a new booking uid (unlike the upstream reschedule, which cancels + re-creates).
 *
 * That is why it does not go through RegularBookingService / handleCancelBooking: both fan out to
 * the calendar manager and the e-mail manager.
 *
 * Guards, in order:
 *  1. **Google is re-read right before the write** (authoritative). The requested target must be what
 *     Google shows NOW: for `moved` the event exists with exactly `start`/`end`; for `removed` Google
 *     answers 404/410 (with the calendar itself still readable) or `cancelled`. A stale detector
 *     observation (A → B arriving after the event already went B → C) is refused with
 *     GOOGLE_STATE_MISMATCH instead of pinning Cal at B. A FAILED read is `google_read_failed`.
 *  2. **Compare-and-swap on `expectedStart`** in the same transaction that writes.
 *
 * The write is ONE database transaction that also does the bookkeeping upstream would have done,
 * because API v2's PrismaWriteService is a bare PrismaClient WITHOUT the `@calcom/prisma` extensions:
 *  - `idempotencyKey` (unique per host+slot): cleared on `removed` (as the cancel extension does),
 *    recomputed for the new slot on `moved` — otherwise the old slot stays "taken" forever and any new
 *    booking there fails with a 409. A collision on `moved` means another live booking of this host
 *    already sits at the new time → 409 SLOT_TAKEN, nothing written.
 *  - pending `WebhookScheduledTriggers` and unfinished `Task` rows of the booking are deleted (as
 *    upstream cancel does), so nothing fires at the old time. After a `moved` they are NOT re-scheduled
 *    (that would be fan-out); Dokumentuj uses no Cal webhooks.
 *
 * Event state is compared, not the etag: the etag changes on ANY edit (title, description, guests),
 * which would turn harmless edits into conflicts; the start/end/existence are what this endpoint writes.
 */

export type ReconcileChange = "moved" | "removed";

export type ReconciledBooking = {
  uid: string;
  start: string;
  end: string;
  status: string;
  scheduledTriggers: number;
};

export type GoogleSeen = {
  eventId: string;
  present?: boolean;
  start?: string;
  end?: string;
  status?: string;
  etag?: string;
  updated?: string;
};

export type ConflictCode =
  | "NOT_ACTIVE"
  | "START_MISMATCH"
  | "SLOT_TAKEN"
  | "GOOGLE_STATE_MISMATCH"
  | "NO_GOOGLE_REFERENCE"
  | "AMBIGUOUS_GOOGLE_REFERENCE"
  | "GOOGLE_EVENT_MISMATCH";

export type ReconcileResult =
  | { outcome: "updated" | "noop"; booking: ReconciledBooking; google: GoogleSeen }
  | { outcome: "not_found" }
  | { outcome: "google_read_failed" }
  | { outcome: "conflict"; code: ConflictCode; booking: ReconciledBooking; google?: GoogleSeen };

type Row = {
  id: number;
  uid: string;
  userId: number | null;
  reassignById: number | null;
  startTime: Date;
  endTime: Date;
  status: string;
  cancellationReason: string | null;
  user: { email: string | null } | null;
  _count: { scheduledTriggers: number };
};

type Ref = {
  uid: string;
  externalCalendarId: string | null;
  credential: { key: unknown } | null;
  delegationCredential: { id: string } | null;
};

/** Shown to attendees on Cal's booking page, so it says what happened and nothing internal. */
export const RECONCILE_CANCELLATION_REASON = "Schůzka byla odstraněna z kalendáře hostitele.";

/** Same formula as `@calcom/prisma` `bookingIdempotencyKeyExtension` (create). */
export function bookingIdempotencyKey(start: Date, end: Date, userId: number | null, reassignById: number | null) {
  return uuidv5(
    `${start.valueOf()}.${end.valueOf()}.${userId ?? undefined}${reassignById ? `.${reassignById}` : ""}`,
    uuidv5.URL
  );
}

@Injectable()
export class BookingReconcileService {
  private readonly logger = new Logger("BookingReconcileService");

  constructor(
    private readonly dbWrite: PrismaWriteService,
    private readonly google: GoogleCalendarService
  ) {}

  async reconcile(params: {
    userId: number;
    uid: string;
    change: ReconcileChange;
    expectedStart: Date;
    start?: Date;
    end?: Date;
    googleEventId?: string;
  }): Promise<ReconcileResult> {
    const prisma = this.dbWrite.prisma;
    const owned = { uid: params.uid, userId: params.userId };
    if (params.change === "moved" && (!params.start || !params.end)) throw new Error("moved needs start and end");

    const row = await this.readRow(prisma, owned);
    if (!row) return { outcome: "not_found" };

    // ── 1. Authoritative Google read ────────────────────────────────────────────────────────────
    const refs = (await prisma.bookingReference.findMany({
      where: { bookingId: row.id, type: GOOGLE_CALENDAR_TYPE, deleted: null },
      select: {
        uid: true,
        externalCalendarId: true,
        credential: { select: { key: true } },
        delegationCredential: { select: { id: true } },
      },
    })) as Ref[];
    if (refs.length === 0) return { outcome: "conflict", code: "NO_GOOGLE_REFERENCE", booking: toOutput(row) };
    if (refs.length > 1) return { outcome: "conflict", code: "AMBIGUOUS_GOOGLE_REFERENCE", booking: toOutput(row) };
    const ref = refs[0];
    if (params.googleEventId && params.googleEventId !== ref.uid) {
      // Google was not read — report only which event belongs to the booking.
      return { outcome: "conflict", code: "GOOGLE_EVENT_MISMATCH", booking: toOutput(row), google: { eventId: ref.uid } };
    }

    let google: GoogleSeen;
    try {
      const read = await this.google.readEventForReference({
        uid: ref.uid,
        externalCalendarId: ref.externalCalendarId,
        credentialKey: ref.credential?.key as never,
        delegationCredential: ref.delegationCredential,
        ownerEmail: row.user?.email ?? undefined,
      });
      google =
        read.state === "absent"
          ? { eventId: ref.uid, present: false }
          : {
              eventId: ref.uid,
              present: true,
              start: instantIso(read.event.start),
              end: instantIso(read.event.end),
              status: String(read.event.status ?? ""),
              etag: String((read.event as { etag?: string }).etag ?? ""),
              updated: String((read.event as { updated?: string }).updated ?? ""),
            };
    } catch (error) {
      this.logger.warn(`reconcile ${params.uid}: Google read failed — ${(error as Error)?.message}`);
      return { outcome: "google_read_failed" };
    }

    const googleAgrees =
      params.change === "removed"
        ? !google.present
        : google.present === true &&
          google.start === params.start?.toISOString() &&
          google.end === params.end?.toISOString();
    if (!googleAgrees) {
      return { outcome: "conflict", code: "GOOGLE_STATE_MISMATCH", booking: toOutput(row), google };
    }

    // ── 2. Compare-and-swap write + bookkeeping, one transaction ────────────────────────────────
    const where = { ...owned, status: BookingStatus.ACCEPTED, startTime: params.expectedStart };
    let count = 0;
    try {
      count = await prisma.$transaction(async (tx) => {
        const res =
          params.change === "moved"
            ? await tx.booking.updateMany({
                where,
                data: {
                  startTime: params.start,
                  endTime: params.end,
                  idempotencyKey: bookingIdempotencyKey(
                    params.start as Date,
                    params.end as Date,
                    row.userId,
                    row.reassignById
                  ),
                },
              })
            : await tx.booking.updateMany({
                where,
                data: {
                  status: BookingStatus.CANCELLED,
                  cancellationReason: RECONCILE_CANCELLATION_REASON,
                  idempotencyKey: null,
                },
              });
        if (res.count > 0) {
          await tx.webhookScheduledTriggers.deleteMany({ where: { bookingId: row.id } });
          await tx.task.deleteMany({ where: { referenceUid: row.uid, succeededAt: null } });
        }
        return res.count;
      });
    } catch (error) {
      // Unique idempotencyKey: another live booking of this host already sits at the new time. The
      // transaction rolled back, so `row` is still the current state.
      if ((error as { code?: string })?.code === "P2002") {
        return { outcome: "conflict", code: "SLOT_TAKEN", booking: toOutput(row), google };
      }
      throw error;
    }

    const after = await this.readRow(prisma, owned);
    if (!after) return { outcome: "not_found" };
    const booking = toOutput(after);
    if (count > 0) return { outcome: "updated", booking, google };

    // Nothing was written: either the row is already in the target state (a retry), or it moved on.
    const status = String(after.status).toLowerCase();
    if (params.change === "removed") {
      // Only OUR earlier reconcile counts as "already done". A booking Cal cancelled for another reason
      // (customer, reschedule → successor uid) is not aligned with what the caller believes.
      if (status === "cancelled" && after.cancellationReason === RECONCILE_CANCELLATION_REASON) {
        return { outcome: "noop", booking, google };
      }
      if (status !== "accepted") return { outcome: "conflict", code: "NOT_ACTIVE", booking, google };
      return { outcome: "conflict", code: "START_MISMATCH", booking, google };
    }
    if (status !== "accepted") return { outcome: "conflict", code: "NOT_ACTIVE", booking, google };
    if (
      after.startTime.getTime() === params.start?.getTime() &&
      after.endTime.getTime() === params.end?.getTime()
    ) {
      return { outcome: "noop", booking, google };
    }
    return { outcome: "conflict", code: "START_MISMATCH", booking, google };
  }

  private async readRow(
    prisma: PrismaWriteService["prisma"],
    owned: { uid: string; userId: number }
  ): Promise<Row | null> {
    return (await prisma.booking.findFirst({
      where: owned,
      select: {
        id: true,
        uid: true,
        userId: true,
        reassignById: true,
        startTime: true,
        endTime: true,
        status: true,
        cancellationReason: true,
        user: { select: { email: true } },
        _count: { select: { scheduledTriggers: true } },
      },
    })) as Row | null;
  }
}

/** Google `{dateTime, date, timeZone}` → ISO instant; all-day (`date` only) or missing → undefined. */
function instantIso(part: { dateTime?: string | null } | null | undefined): string | undefined {
  const dt = part?.dateTime;
  if (!dt) return undefined;
  const d = new Date(dt);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function toOutput(row: Row): ReconciledBooking {
  return {
    uid: row.uid,
    start: row.startTime.toISOString(),
    end: row.endTime.toISOString(),
    status: String(row.status).toLowerCase(),
    scheduledTriggers: row._count?.scheduledTriggers ?? 0,
  };
}
