import { BookingReconcileController } from "@/platform/dokumentuj/booking-reconcile.controller";
import { EmailCopiesController } from "@/platform/dokumentuj/email-copies.controller";
import { BookingReconcileService } from "@/platform/dokumentuj/services/booking-reconcile.service";
import { EmailCopiesService } from "@/platform/dokumentuj/services/email-copies.service";
import { CalUnifiedCalendarsModule } from "@/modules/cal-unified-calendars/cal-unified-calendars.module";
import { OAuthClientModule } from "@/modules/oauth-clients/oauth-client.module";
import { PrismaModule } from "@/modules/prisma/prisma.module";
import { TokensModule } from "@/modules/tokens/tokens.module";
import { Module } from "@nestjs/common";

@Module({
  imports: [PrismaModule, TokensModule, OAuthClientModule, CalUnifiedCalendarsModule],
  providers: [EmailCopiesService, BookingReconcileService],
  controllers: [EmailCopiesController, BookingReconcileController],
})
export class DokumentujModule {}
