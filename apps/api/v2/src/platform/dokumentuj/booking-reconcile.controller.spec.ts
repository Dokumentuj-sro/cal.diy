import { BookingReconcileController } from "@/platform/dokumentuj/booking-reconcile.controller";
import { ISO_WITH_ZONE } from "@/platform/dokumentuj/inputs/reconcile-booking.input";
import type { BookingReconcileService, ReconcileResult } from "@/platform/dokumentuj/services/booking-reconcile.service";
import { BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { UserWithProfile } from "@/modules/users/users.repository";

/**
 * Pins the response/error shapes Leadapp parses (`cal.parse_reconcile_error` reads
 * `error.details` = the exception's `getResponse()` through HttpExceptionFilter).
 */
const user = { id: 7 } as UserWithProfile;
const booking = { uid: "uid-1", start: "2026-12-10T09:00:00.000Z", end: "2026-12-10T09:30:00.000Z", status: "accepted", scheduledTriggers: 0 };

function controllerReturning(result: ReconcileResult) {
  const reconcile = jest.fn().mockResolvedValue(result);
  const controller = new BookingReconcileController({ reconcile } as unknown as BookingReconcileService);
  return { controller, reconcile };
}

const removed = { change: "removed" as const, expectedStart: "2026-12-10T09:00:00.000Z" };

describe("BookingReconcileController", () => {
  it("200 carries changed, booking and google", async () => {
    const google = { eventId: "gev-1", present: false };
    const { controller, reconcile } = controllerReturning({ outcome: "updated", booking, google });
    await expect(controller.reconcile(user, "uid-1", removed)).resolves.toEqual({
      status: "success",
      data: { changed: true, booking, google },
    });
    expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ userId: 7, uid: "uid-1", change: "removed" }));
  });

  it("noop is 200 with changed:false", async () => {
    const { controller } = controllerReturning({ outcome: "noop", booking, google: { eventId: "gev-1" } });
    await expect(controller.reconcile(user, "uid-1", removed)).resolves.toMatchObject({ data: { changed: false } });
  });

  it("404 'Booking not found' for a missing or foreign booking", async () => {
    const { controller } = controllerReturning({ outcome: "not_found" });
    const err = await controller.reconcile(user, "uid-1", removed).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect(err.message).toBe("Booking not found");
  });

  it("409 details carry code, booking and google", async () => {
    const google = { eventId: "gev-1", present: true, start: "2026-12-12T08:00:00.000Z" };
    const { controller } = controllerReturning({ outcome: "conflict", code: "GOOGLE_STATE_MISMATCH", booking, google });
    const err = await controller.reconcile(user, "uid-1", removed).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toEqual({ code: "GOOGLE_STATE_MISMATCH", booking, google });
  });

  it("503 GOOGLE_READ_FAILED", async () => {
    const { controller } = controllerReturning({ outcome: "google_read_failed" });
    const err = await controller.reconcile(user, "uid-1", removed).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toEqual({ code: "GOOGLE_READ_FAILED" });
  });

  it("400 when moved has no start before end, and the service is not called", async () => {
    for (const body of [
      { change: "moved" as const, expectedStart: removed.expectedStart },
      { change: "moved" as const, expectedStart: removed.expectedStart, start: "2026-12-11T13:30:00Z", end: "2026-12-11T13:00:00Z" },
      { change: "moved" as const, expectedStart: removed.expectedStart, start: "2026-13-45T13:00:00Z", end: "2026-12-11T13:30:00Z" },
    ]) {
      const { controller, reconcile } = controllerReturning({ outcome: "not_found" });
      await expect(controller.reconcile(user, "uid-1", body)).rejects.toBeInstanceOf(BadRequestException);
      expect(reconcile).not.toHaveBeenCalled();
    }
  });

  it("400 when expectedStart is not a real date-time", async () => {
    const { controller, reconcile } = controllerReturning({ outcome: "not_found" });
    await expect(
      controller.reconcile(user, "uid-1", { change: "removed", expectedStart: "2026-13-45T09:00:00Z" })
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("input regex requires a full date-time with an explicit zone", () => {
    for (const ok of ["2026-12-10T09:00:00.000Z", "2026-12-10T10:00:00+01:00", "2026-12-10T09:00Z"]) {
      expect(ok).toMatch(ISO_WITH_ZONE);
    }
    for (const bad of ["2026-12-10", "2026-12-10T09:00:00", "2026-12-10 09:00:00Z", "2026-12-10T09:00:00+0100"]) {
      expect(bad).not.toMatch(ISO_WITH_ZONE);
    }
  });
});
