import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AvailabilitySlot, Document, DocumentType, DriverProfile, OperatingArea, User, Vehicle } from '../database/entities';
import { DriverProfileService } from './driver-profile.service';
import { DriverStandingService } from './driver-standing.service';
import { DriverProfileController } from './driver-profile.controller';
import { DriverAdminController } from './driver-admin.controller';
import { DriverDocumentsService } from './driver-documents.service';
import { DriverDocumentsController } from './driver-documents.controller';
import { StorageService } from '../storage/storage.service';
import { OcrService } from '../ocr/ocr.service';
import { RealtimeModule } from '../realtime/realtime.module';

@Module({
  imports: [TypeOrmModule.forFeature([DriverProfile, Vehicle, AvailabilitySlot, OperatingArea, User, Document, DocumentType]), RealtimeModule],
  controllers: [DriverProfileController, DriverAdminController, DriverDocumentsController],
  providers: [DriverProfileService, DriverStandingService, DriverDocumentsService, StorageService, OcrService],
})
export class DriverModule {}
