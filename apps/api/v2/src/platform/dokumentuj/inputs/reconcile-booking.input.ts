import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsIn, IsOptional, IsString, Matches, MaxLength, ValidateIf } from "class-validator";

/**
 * Full ISO 8601 date-time WITH an explicit zone (`Z` or `±hh:mm`). A date-only value or one without
 * a zone would be read in the server's time zone by `new Date()` — and this endpoint compares instants.
 */
export const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
const ISO_MESSAGE = "$property must be an ISO 8601 date-time with Z or an explicit offset";

export class ReconcileBookingInput {
  @ApiProperty({
    enum: ["moved", "removed"],
    description: "moved = the host moved the Google event; removed = the host deleted it",
  })
  @IsIn(["moved", "removed"])
  change!: "moved" | "removed";

  @ApiProperty({
    description: "Compare-and-swap: the booking start the caller believes Cal still holds (ISO 8601 with zone)",
    example: "2026-12-10T09:00:00.000Z",
  })
  @Matches(ISO_WITH_ZONE, { message: ISO_MESSAGE })
  expectedStart!: string;

  @ApiPropertyOptional({ description: "New start (ISO 8601 with zone) — required for moved" })
  @ValidateIf((o: ReconcileBookingInput) => o.change === "moved")
  @Matches(ISO_WITH_ZONE, { message: ISO_MESSAGE })
  start?: string;

  @ApiPropertyOptional({ description: "New end (ISO 8601 with zone) — required for moved" })
  @ValidateIf((o: ReconcileBookingInput) => o.change === "moved")
  @Matches(ISO_WITH_ZONE, { message: ISO_MESSAGE })
  end?: string;

  @ApiPropertyOptional({
    description: "Google event id the caller observed; must match the booking's Google reference if given",
  })
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  googleEventId?: string;
}
