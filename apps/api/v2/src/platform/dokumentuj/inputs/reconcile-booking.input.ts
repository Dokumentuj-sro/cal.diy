import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsDateString, IsIn, IsOptional, IsString, MaxLength, ValidateIf } from "class-validator";

export class ReconcileBookingInput {
  @ApiProperty({
    enum: ["moved", "removed"],
    description: "moved = the host moved the Google event; removed = the host deleted it",
  })
  @IsIn(["moved", "removed"])
  change!: "moved" | "removed";

  @ApiProperty({
    description: "Compare-and-swap: the booking start the caller believes Cal still holds (ISO 8601)",
    example: "2026-12-10T09:00:00.000Z",
  })
  @IsDateString()
  expectedStart!: string;

  @ApiPropertyOptional({ description: "New start (ISO 8601) — required for moved" })
  @ValidateIf((o: ReconcileBookingInput) => o.change === "moved")
  @IsDateString()
  start?: string;

  @ApiPropertyOptional({ description: "New end (ISO 8601) — required for moved" })
  @ValidateIf((o: ReconcileBookingInput) => o.change === "moved")
  @IsDateString()
  end?: string;

  @ApiPropertyOptional({
    description: "Google event id the caller observed; must match the booking's Google reference if given",
  })
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  googleEventId?: string;
}
