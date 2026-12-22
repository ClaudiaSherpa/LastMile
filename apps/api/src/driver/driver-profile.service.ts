import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import * as argon2 from 'argon2';
import { DriverStatus, JwtPayload, Role, VEHICLE_CAPACITY_KG, VehicleType } from '@sherpa/shared';
import { AuditService } from '../audit/audit.service';
import { AvailabilitySlot, DriverProfile, OperatingArea, User, Vehicle } from '../database/entities';

export interface UpdateProfileInput {
  // personal / contact
  name?: string;
  email?: string;
  phone?: string;
  address?: string;
  cedula?: string; // admin-only (identity)
  vehicle?: { type?: VehicleType; plate?: string; brand?: string; model?: string; year?: number | string; color?: string };
  // banking details (editable by the driver and by ops)
  banking?: { bankName?: string; branchAddress?: string; accountNumber?: string; accountType?: string; swiftCode?: string; transitNumber?: string };
  zones?: string[]; // operating-area slugs
  days?: number[]; // weekday 0=Sun..6=Sat
  blocks?: string[]; // madrugada|manana|tarde|noche
  // security / eligibility (admin + security officer only)
  securityCleared?: boolean;
  eligible?: boolean;
  status?: DriverStatus;
  rateCardId?: string | null; // assigned pay rate card
}

@Injectable()
export class DriverProfileService {
  constructor(
    @InjectRepository(DriverProfile) private drivers: Repository<DriverProfile>,
    @InjectRepository(Vehicle) private vehicles: Repository<Vehicle>,
    @InjectRepository(AvailabilitySlot) private slots: Repository<AvailabilitySlot>,
    @InjectRepository(OperatingArea) private areas: Repository<OperatingArea>,
    @InjectRepository(User) private users: Repository<User>,
    private readonly audit: AuditService,
  ) {}

  async get(driverId: string) {
    const d = await this.drivers.findOne({
      where: { id: driverId },
      relations: { user: true, vehicles: true, operatingAreas: true, availability: true },
    });
    if (!d) throw new NotFoundException('Driver not found');
    const v = d.vehicles?.[0];
    return {
      id: d.id,
      name: d.user?.fullName,
      phone: d.user?.phone,
      email: d.user?.email,
      address: d.address,
      cedula: d.cedula,
      banking: {
        bankName: d.bankName ?? null,
        branchAddress: d.branchAddress ?? null,
        accountNumber: d.accountNumber ?? null,
        accountType: d.accountType ?? null,
        swiftCode: d.swiftCode ?? null,
        transitNumber: d.transitNumber ?? null,
      },
      status: d.status,
      tier: d.tier,
      score: d.score,
      eligible: d.eligible,
      securityCleared: d.securityCleared,
      rateCardId: d.rateCardId ?? null,
      vehicle: v
        ? { type: v.type, plate: v.plate, brand: v.brand, model: v.model, year: v.year, color: v.color, capacityKg: v.capacityKg }
        : null,
      zones: d.operatingAreas?.map((a) => a.slug) ?? [],
      days: Array.from(new Set((d.availability ?? []).map((s) => s.weekday))).sort((a, b) => a - b),
      blocks: Array.from(new Set((d.availability ?? []).map((s) => s.block))),
    };
  }

  /** Admin: set the driver's login password directly to a typed value. */
  async setPassword(driverId: string, password: string) {
    if (!password || password.length < 6) throw new BadRequestException('Password must be at least 6 characters');
    const d = await this.drivers.findOne({ where: { id: driverId }, relations: { user: true } });
    if (!d?.user) throw new NotFoundException('Driver has no user account');
    d.user.passwordHash = await argon2.hash(password);
    d.user.active = true;
    await this.users.save(d.user);
    return { ok: true };
  }

  /** Driver self-service update — personal/contact/vehicle/availability, no security flags. */
  update(driverId: string, input: UpdateProfileInput) {
    return this.apply(driverId, input, false);
  }

  /** Ops update (admin + security officer) — everything the driver can change plus identity & security flags. */
  adminUpdate(driverId: string, input: UpdateProfileInput, actor?: JwtPayload) {
    return this.apply(driverId, input, true, actor);
  }

  private async apply(driverId: string, input: UpdateProfileInput, admin: boolean, actor?: JwtPayload) {
    const d = await this.drivers.findOne({ where: { id: driverId }, relations: { user: true, vehicles: true, operatingAreas: true } });
    if (!d) throw new NotFoundException('Driver not found');

    // user contact fields (name/email/phone). phone is also the driver's login username.
    if (d.user && (input.name != null || input.email != null || input.phone != null)) {
      if (input.name != null) d.user.fullName = input.name;
      if (input.email != null) d.user.email = input.email || undefined;
      if (input.phone != null) d.user.phone = input.phone || undefined;
      try {
        await this.users.save(d.user);
      } catch (e: any) {
        if (e?.code === '23505') throw new BadRequestException('Email or phone already in use by another account');
        throw e;
      }
    }

    // driver-profile scalar fields
    let saveDriver = false;
    if (input.address != null) { d.address = input.address; saveDriver = true; }
    if (input.banking) {
      const b = input.banking;
      if (b.bankName != null) d.bankName = b.bankName || (null as any);
      if (b.branchAddress != null) d.branchAddress = b.branchAddress || (null as any);
      if (b.accountNumber != null) d.accountNumber = b.accountNumber || (null as any);
      if (b.accountType != null) d.accountType = b.accountType || (null as any);
      if (b.swiftCode != null) d.swiftCode = b.swiftCode || (null as any);
      if (b.transitNumber != null) d.transitNumber = b.transitNumber || (null as any);
      saveDriver = true;
    }
    if (admin) {
      if (input.cedula != null) { d.cedula = input.cedula; saveDriver = true; }
      if (typeof input.securityCleared === 'boolean') { d.securityCleared = input.securityCleared; saveDriver = true; }
      if (typeof input.eligible === 'boolean') {
        if (input.eligible && d.blockedAt) throw new BadRequestException('This driver is permanently blocked');
        // overriding the interviewer's "not eligible" call: admins only, recorded + audited
        if (input.eligible && !d.eligible && d.interviewDecision === 'not_eligible') {
          if (actor?.role !== Role.ADMIN) throw new ForbiddenException('The interviewer marked this driver not eligible. Only an admin can override that.');
          d.eligibilityOverrideAt = new Date();
          d.eligibilityOverrideById = actor.sub;
          await this.audit.log({ actorUserId: actor.sub, action: 'eligibility.override', entity: 'DriverProfile', entityId: d.id,
            before: { eligible: false, interviewDecision: 'not_eligible', interviewerId: d.interviewerId ?? null }, after: { eligible: true } });
        }
        d.eligible = input.eligible; saveDriver = true;
      }
      if (input.status != null) { d.status = input.status; saveDriver = true; }
      if (input.rateCardId !== undefined) { d.rateCardId = input.rateCardId || undefined; saveDriver = true; }
    }
    if (saveDriver) await this.drivers.save(d);

    // vehicle
    if (input.vehicle) {
      const v = d.vehicles?.[0] ?? this.vehicles.create({ driver: d });
      if (input.vehicle.type) {
        v.type = input.vehicle.type;
        v.capacityKg = VEHICLE_CAPACITY_KG[input.vehicle.type];
      }
      if (input.vehicle.plate != null) v.plate = String(input.vehicle.plate).toUpperCase();
      if (input.vehicle.brand != null) v.brand = input.vehicle.brand;
      if (input.vehicle.model != null) v.model = input.vehicle.model;
      if (input.vehicle.color != null) v.color = input.vehicle.color;
      if (input.vehicle.year != null) v.year = parseInt(String(input.vehicle.year), 10) || undefined;
      await this.vehicles.save(v);
    }

    // operating zones
    if (Array.isArray(input.zones)) {
      d.operatingAreas = input.zones.length ? await this.areas.find({ where: { slug: In(input.zones) } }) : [];
      await this.drivers.save(d);
    }

    // availability = days × blocks (replace the driver's slots)
    if (Array.isArray(input.days) || Array.isArray(input.blocks)) {
      const existing = await this.slots.find({ where: { driver: { id: driverId } } });
      const days = input.days ?? Array.from(new Set(existing.map((s) => s.weekday)));
      const blocks = input.blocks ?? Array.from(new Set(existing.map((s) => s.block)));
      await this.slots.delete({ driver: { id: driverId } });
      const rows = days.flatMap((wd) => blocks.map((b) => this.slots.create({ driver: d, weekday: wd, block: b })));
      if (rows.length) await this.slots.save(rows);
    }

    return this.get(driverId);
  }
}
