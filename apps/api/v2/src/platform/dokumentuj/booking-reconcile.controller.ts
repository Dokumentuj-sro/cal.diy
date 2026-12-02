import { ReconcileBookingInput } from "@/platform/dokumentuj/inputs/reconcile-booking.input";
import { BookingReconcileService } from "@/platform/dokumentuj/services/booking-reconcile.service";
import { API_VERSIONS_VALUES } from "@/lib/api-versions";
import { API_KEY_OR_ACCESS_TOKEN_HEADER } from "@/lib/docs/headers";
import { GetUser } from "@/modules/auth/decorators/get-user/get-user.decorator";
import { Permissions } from "@/modules/auth/decorators/permissions/permissions.decorator";
import { ApiAuthGuard } from "@/modules/auth/guards/api-auth/api-auth.guard";
import { PermissionsGuard } from "@/modules/auth/guards/permissions/permissions.guard";
import { UserWithProfile } from "@/modules/users/users.repository";
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from "@nestjs/common";
import { ApiHeader, ApiOperation, ApiTags as DocsTags } from "@nestjs/swagger";

import { BOOKING_WRITE, SUCCESS_STATUS } from "@calcom/platform-constants";

@Controller({
  path: "/v2/dokumentuj/bookings",
  version: API_VERSIONS_VALUES,
})
@UseGuards(ApiAuthGuard, PermissionsGuard)
@DocsTags("Dokumentuj")
@ApiHeader(API_KEY_OR_ACCESS_TOKEN_HEADER)
export class BookingReconcileController {
  constructor(private readonly reconcileService: BookingReconcileService) {}

  @Post("/:bookingUid/reconcile")
  @HttpCode(HttpStatus.OK)
  @Permissions([BOOKING_WRITE])
  @ApiOperation({
    summary: "Reconcile a booking with a manual Google Calendar change",
    description:
      "Dokumentuj fork (leadapp ADR-0081): database-only update of a booking the authenticated user organizes, " +
      "after the host already moved or deleted its Google event by hand. Never writes to Google Calendar, " +
      "never sends e-mails, never creates a new uid. Google is re-read right before the write: the requested " +
      "target must be what Google shows now (409 GOOGLE_STATE_MISMATCH otherwise; 503 GOOGLE_READ_FAILED when " +
      "the read fails — never treated as absence). Compare-and-swap on expectedStart: 409 START_MISMATCH when " +
      "the booking is no longer at that start; a retry of an applied change returns changed: false.",
  })
  async reconcile(
    @GetUser() user: UserWithProfile,
    @Param("bookingUid") bookingUid: string,
    @Body() body: ReconcileBookingInput
  ) {
    const expectedStart = new Date(body.expectedStart);
    const start = body.start ? new Date(body.start) : undefined;
    const end = body.end ? new Date(body.end) : undefined;
    if (Number.isNaN(expectedStart.getTime())) {
      throw new BadRequestException("expectedStart is not a valid date-time");
    }
    // NaN compares false, so an impossible start/end also ends here.
    if (body.change === "moved" && !(start && end && start.getTime() < end.getTime())) {
      throw new BadRequestException("moved needs start before end");
    }
    const res = await this.reconcileService.reconcile({
      userId: user.id,
      uid: bookingUid,
      change: body.change,
      expectedStart,
      start,
      end,
      googleEventId: body.googleEventId || undefined,
    });
    if (res.outcome === "not_found") {
      // Same answer for "no such uid" and "someone else's booking": the key owner must not learn more.
      throw new NotFoundException("Booking not found");
    }
    if (res.outcome === "google_read_failed") {
      throw new ServiceUnavailableException({ code: "GOOGLE_READ_FAILED" });
    }
    if (res.outcome === "conflict") {
      throw new ConflictException({ code: res.code, booking: res.booking, google: res.google ?? null });
    }
    return {
      status: SUCCESS_STATUS,
      data: { changed: res.outcome === "updated", booking: res.booking, google: res.google },
    };
  }
}
