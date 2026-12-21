import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DriverDay } from '../database/entities';
import { StorageService } from '../storage/storage.service';
import { OcrService } from '../ocr/ocr.service';
import { barbadosDate, shiftDate } from '../common/local-date';

// day-mileage sanity thresholds (km)
const MILEAGE_WARN_KM = 100;
const MILEAGE_MAX_KM = 200;

export interface CheckInInput {
  operationalDate?: string;
  depotArrivalAt?: string;
  packagesPicked?: number;
  depotDepartureAt?: string;
  startMileage?: number;
}
export interface CheckOutInput {
  operationalDate?: string;
  depotReturnAt?: string;
  endMileage?: number;
  successfulDeliveries?: number;
  packagesReturned?: number;
}

@Injectable()
export class DriverDayService {
  constructor(
    @InjectRepository(DriverDay) private readonly days: Repository<DriverDay>,
    private readonly storage: StorageService,
    private readonly ocr: OcrService,
  ) {}

  // Operational dates are Barbados calendar days — NOT UTC. Using UTC rolled the
  // day over at 20:00 local, so evening check-outs landed on an empty "tomorrow".
  private today() { return barbadosDate(); }

  /**
   * Capture an odometer photo for the start or end of the route: store the image,
   * OCR the reading, set the mileage + photo reference on the day-sheet.
   */
  async setOdometer(
    driverId: string,
    which: 'start' | 'end',
    file: { buffer: Buffer; originalname: string; mimetype: string },
    operationalDate?: string,
  ) {
    if (!file) throw new BadRequestException('Photo is required');
    if (which !== 'start' && which !== 'end') throw new BadRequestException('which must be start or end');
    const d = await this.findOrCreate(driverId, operationalDate || this.today());
    const stored = await this.storage.save(file.buffer, file.originalname, file.mimetype);
    const read = await this.ocr.readOdometer(file.buffer, file.mimetype);
    if (which === 'start') {
      d.startMileagePhoto = stored.fileRef;
      if (read.value != null) d.startMileage = read.value;
    } else {
      d.endMileagePhoto = stored.fileRef;
      if (read.value != null) d.endMileage = read.value;
    }
    await this.days.save(d);
    return { ...this.dto(d), ocr: { value: read.value, skipped: read.skipped, reason: read.reason }, which };
  }

  /** Read the stored odometer photo for a driver's day (own or Ops access). */
  async odometerFile(driverId: string, which: 'start' | 'end', operationalDate?: string): Promise<{ buffer: Buffer; fileRef: string }> {
    const d = await this.days.findOne({ where: { driverId, operationalDate: operationalDate || this.today() } });
    const ref = which === 'end' ? d?.endMileagePhoto : d?.startMileagePhoto;
    if (!ref) throw new NotFoundException('No odometer photo');
    try { return { buffer: this.storage.read(ref), fileRef: ref }; }
    catch { throw new NotFoundException('Photo missing from storage'); }
  }

  private async findOrCreate(driverId: string, operationalDate: string): Promise<DriverDay> {
    let d = await this.days.findOne({ where: { driverId, operationalDate } });
    if (!d) d = this.days.create({ driverId, operationalDate });
    return d;
  }

  async getDay(driverId: string, date?: string) {
    const operationalDate = date || this.today();
    const d = await this.days.findOne({ where: { driverId, operationalDate } });
    if (d) return this.dto(d);
    // No explicit date and nothing today: resume yesterday's route if it was
    // started but never closed (driver finishing after midnight / next morning).
    if (!date) {
      const prev = await this.days.findOne({ where: { driverId, operationalDate: shiftDate(operationalDate, -1) } });
      if (prev && prev.depotArrivalAt && !prev.depotReturnAt) return this.dto(prev);
    }
    return { operationalDate, exists: false };
  }

  async checkIn(driverId: string, input: CheckInInput) {
    const d = await this.findOrCreate(driverId, input.operationalDate || this.today());
    if (input.depotArrivalAt) d.depotArrivalAt = new Date(input.depotArrivalAt);
    if (input.packagesPicked != null) d.packagesPicked = input.packagesPicked;
    if (input.depotDepartureAt) d.depotDepartureAt = new Date(input.depotDepartureAt);
    if (input.startMileage != null) d.startMileage = input.startMileage;
    return this.dto(await this.days.save(d));
  }

  async checkOut(driverId: string, input: CheckOutInput) {
    const d = await this.findOrCreate(driverId, input.operationalDate || this.today());
    if (input.depotReturnAt) d.depotReturnAt = new Date(input.depotReturnAt);
    if (input.endMileage != null) d.endMileage = input.endMileage;
    if (input.successfulDeliveries != null) d.successfulDeliveries = input.successfulDeliveries;
    if (input.packagesReturned != null) d.packagesReturned = input.packagesReturned;

    // ── validate the end-of-day figures (authoritative; the app also pre-checks) ──
    if (d.depotReturnAt && d.depotDepartureAt && d.depotReturnAt.getTime() <= new Date(d.depotDepartureAt).getTime()) {
      throw new BadRequestException('Return time must be after the departure time — if you returned after midnight, set the return date to the next day.');
    }
    if (d.endMileage != null && d.startMileage != null) {
      if (d.endMileage <= d.startMileage) {
        throw new BadRequestException(`End mileage (${d.endMileage}) must be greater than start mileage (${d.startMileage}).`);
      }
      const dayKm = Math.round((d.endMileage - d.startMileage) * 10) / 10;
      if (dayKm > MILEAGE_MAX_KM) {
        throw new BadRequestException(`Day mileage ${dayKm} km exceeds ${MILEAGE_MAX_KM} km — please verify the odometer readings.`);
      }
    }
    // delivered + brought-back must equal what was picked up
    if (d.packagesPicked != null && d.successfulDeliveries != null && d.packagesReturned != null) {
      if (d.successfulDeliveries + d.packagesReturned !== d.packagesPicked) {
        throw new BadRequestException(
          `Delivered (${d.successfulDeliveries}) + returned (${d.packagesReturned}) must equal packages picked up (${d.packagesPicked}).`,
        );
      }
    }
    return this.dto(await this.days.save(d));
  }

  private dto(d: DriverDay) {
    const picked = d.packagesPicked;
    const success = d.successfulDeliveries;
    const mileage = d.startMileage != null && d.endMileage != null ? Math.round((d.endMileage - d.startMileage) * 10) / 10 : null;
    // route status derived from the day-sheet timestamps
    const status = d.depotReturnAt ? 'completed' : d.depotDepartureAt ? 'departed' : d.depotArrivalAt ? 'checked_in' : 'not_started';
    // punctuality: minutes late (negative = early) vs the planned hub arrival
    let arrivalDeltaMin: number | null = null;
    if (d.plannedArrivalAt && d.depotArrivalAt) {
      arrivalDeltaMin = Math.round((new Date(d.depotArrivalAt).getTime() - new Date(d.plannedArrivalAt).getTime()) / 60000);
    }
    return {
      id: d.id,
      operationalDate: d.operationalDate,
      exists: true,
      status,
      plannedArrivalAt: d.plannedArrivalAt,
      arrivalDeltaMin,
      depotArrivalAt: d.depotArrivalAt,
      packagesPicked: d.packagesPicked,
      depotDepartureAt: d.depotDepartureAt,
      startMileage: d.startMileage,
      startMileagePhoto: !!d.startMileagePhoto,
      endMileagePhoto: !!d.endMileagePhoto,
      depotReturnAt: d.depotReturnAt,
      endMileage: d.endMileage,
      successfulDeliveries: d.successfulDeliveries,
      packagesReturned: d.packagesReturned,
      mileage,
      mileageWarning: mileage != null && mileage > MILEAGE_WARN_KM && mileage <= MILEAGE_MAX_KM,
      deliverySuccess: picked != null && picked > 0 && success != null ? Math.round((success / picked) * 100) : null,
    };
  }
}
