import { Controller, Get, NotFoundException, Param, Query } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, In, Repository } from 'typeorm';
import { ApplicationStatus } from '@sherpa/shared';
import { DriverGroupService } from '../messaging/driver-group.service';
import { DeliveryStatus, Role } from '@sherpa/shared';
import { Roles } from '../auth/decorators';
import { barbadosDate, shiftDate } from '../common/local-date';
import {
  Application,
  ApprovalStage,
  Delivery,
  Document,
  DocumentType,
  DriverDay,
  DriverProfile,
  Freight,
  OperatingArea,
} from '../database/entities';

const emptyExportTotals = () => ({
  daySheets: 0, drivers: 0, packagesPicked: 0, packagesDelivered: 0,
  packagesReturned: 0, successRate: null as number | null, mileage: 0, onTimeRate: null as number | null,
});

/**
 * Read-only Ops surface for Phase 1: overview KPIs, driver directory and the
 * applications queue. Every route is role-gated server-side.
 */
@Controller()
export class OverviewController {
  constructor(
    @InjectRepository(DriverProfile) private drivers: Repository<DriverProfile>,
    @InjectRepository(Application) private applications: Repository<Application>,
    @InjectRepository(Freight) private freights: Repository<Freight>,
    @InjectRepository(DocumentType) private docTypes: Repository<DocumentType>,
    @InjectRepository(OperatingArea) private areas: Repository<OperatingArea>,
    @InjectRepository(ApprovalStage) private stages: Repository<ApprovalStage>,
    @InjectRepository(Delivery) private deliveries: Repository<Delivery>,
    @InjectRepository(Document) private documents: Repository<Document>,
    @InjectRepository(DriverDay) private driverDays: Repository<DriverDay>,
    private groups: DriverGroupService,
  ) {}

  @Get('overview')
  @Roles(Role.ADMIN, Role.DISPATCHER, Role.SECURITY_OFFICER)
  async overview() {
    const [drivers, applications, freights, docTypes, areas, stages] = await Promise.all([
      this.drivers.count(),
      // "in queue" = applications awaiting review (matches the approvals queue), not rejected/approved/draft
      this.applications.count({ where: { status: In([ApplicationStatus.IN_REVIEW, ApplicationStatus.RETURNED]) } }),
      this.freights.count(),
      this.docTypes.count(),
      this.areas.count(),
      this.stages.count(),
    ]);
    const moving = await this.drivers
      .createQueryBuilder('d')
      .where('d.status IN (:...s)', { s: ['enroute', 'delivering'] })
      .getCount();
    return {
      drivers,
      driversMoving: moving,
      applications,
      freights,
      config: { documentTypes: docTypes, operatingAreas: areas, approvalStages: stages },
    };
  }

  @Get('drivers')
  @Roles(Role.ADMIN, Role.DISPATCHER, Role.SECURITY_OFFICER)
  async listDrivers() {
    const list = await this.drivers.find({
      relations: { user: true, vehicles: true, operatingAreas: true },
      order: { score: 'DESC' },
    });
    const lastDelivery = await this.lastDeliveryDates();
    const cutoff = shiftDate(barbadosDate(), -30);
    return list.map((d) => {
      const last = lastDelivery.get(d.id) ?? null;
      return {
      ...this.driverRow(d),
      lastDeliveryDate: last,
      // active = delivered in the last 30 days; lapsed = delivered before that; never = signed up, no deliveries
      activity: !last ? 'never' : last >= cutoff ? 'active' : 'lapsed',
      };
    });
  }

  /**
   * driverId -> last Barbados date with at least one successful delivery, taken
   * from day-sheets (successfulDeliveries > 0) and delivered Delivery rows.
   */
  private async lastDeliveryDates(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const bump = (id: string, date: string | null) => {
      if (!id || !date) return;
      const cur = out.get(id);
      if (!cur || date > cur) out.set(id, date);
    };
    const days = await this.driverDays
      .createQueryBuilder('dd')
      .select('dd.driverId', 'driverId')
      .addSelect("TO_CHAR(MAX(dd.operationalDate), 'YYYY-MM-DD')", 'last')
      .where('dd.successfulDeliveries > 0')
      .groupBy('dd.driverId')
      .getRawMany<{ driverId: string; last: string }>();
    for (const r of days) bump(r.driverId, r.last);
    const dels = await this.deliveries
      .createQueryBuilder('d')
      .innerJoin('d.driver', 'dr')
      .select('dr.id', 'driverId')
      .addSelect('MAX(COALESCE(d.completedAt, d.updatedAt))', 'last')
      .where('d.status = :s', { s: DeliveryStatus.DELIVERED })
      .groupBy('dr.id')
      .getRawMany<{ driverId: string; last: string | Date }>();
    for (const r of dels) bump(r.driverId, r.last ? barbadosDate(new Date(r.last)) : null);
    return out;
  }

  private driverRow(d: DriverProfile) {
    return {
      id: d.id,
      name: d.user?.fullName,
      phone: d.user?.phone,
      email: d.user?.email,
      status: d.status,
      tier: d.tier,
      score: d.score,
      eligible: d.eligible,
      securityCleared: d.securityCleared,
      deliveries: d.deliveriesCount,
      acceptanceRate: d.acceptanceRate,
      onTimeRate: d.onTimeRate,
      avgRating: d.avgRating,
      vehicle: d.vehicles?.[0]?.type,
      plate: d.vehicles?.[0]?.plate,
      zones: d.operatingAreas?.map((a) => a.slug),
      lastLng: d.lastLng,
      lastLat: d.lastLat,
      userId: d.user?.id ?? null,
      accessDisabled: !!d.user?.disabledAt,
      blocked: !!d.blockedAt,
      interviewerId: d.interviewerId ?? null,
      interviewDecision: d.interviewDecision ?? null,
    };
  }

  /**
   * Full export of every driver's profile (incl. banking details) for the admin
   * Excel export. Admin only, since it includes identity and banking details.
   * Optional groupId restricts to a driver group's members.
   */
  @Get('drivers-export')
  @Roles(Role.ADMIN)
  async driverProfileExport(@Query('groupId') groupId?: string, @Query('activity') activity?: string) {
    let memberIds: string[] | null = null;
    if (groupId) {
      memberIds = await this.groups.memberIds(groupId);
      if (!memberIds.length) return { count: 0, rows: [] };
    }
    const list = await this.drivers.find({
      where: memberIds ? { id: In(memberIds) } : {},
      relations: { user: true, vehicles: true, operatingAreas: true, availability: true },
      order: { createdAt: 'ASC' },
    });
    const lastDelivery = await this.lastDeliveryDates();
    const cutoff = shiftDate(barbadosDate(), -30);
    const activityOf = (id: string) => { const l = lastDelivery.get(id); return !l ? 'never' : l >= cutoff ? 'active' : 'lapsed'; };
    const filtered = activity && ['active', 'lapsed', 'never'].includes(activity) ? list.filter((d) => activityOf(d.id) === activity) : list;
    const rows = filtered.map((d) => {
      const v = d.vehicles?.[0];
      return {
        name: d.user?.fullName ?? '',
        phone: d.user?.phone ?? '',
        email: d.user?.email ?? '',
        cedula: d.cedula ?? '',
        address: d.address ?? '',
        vehicle: v?.type ?? '',
        plate: v?.plate ?? '',
        brand: v?.brand ?? '',
        model: v?.model ?? '',
        year: v?.year ?? '',
        color: v?.color ?? '',
        tier: d.tier ?? '',
        status: d.status ?? '',
        eligible: d.eligible ? 'yes' : 'no',
        securityCleared: d.securityCleared ? 'yes' : 'no',
        zones: (d.operatingAreas ?? []).map((a) => a.slug).join(', '),
        days: Array.from(new Set((d.availability ?? []).map((s) => s.weekday))).sort((a, b) => a - b).join(', '),
        blocks: Array.from(new Set((d.availability ?? []).map((s) => s.block))).join(', '),
        deliveries: d.deliveriesCount ?? 0,
        activity: activityOf(d.id),
        lastDeliveryDate: lastDelivery.get(d.id) ?? '',
        avgRating: d.avgRating ?? 0,
        bankName: d.bankName ?? '',
        branchAddress: d.branchAddress ?? '',
        accountNumber: d.accountNumber ?? '',
        accountType: d.accountType ?? '',
        transitNumber: d.transitNumber ?? '',
        swiftCode: d.swiftCode ?? '',
        registeredAt: d.createdAt,
      };
    });
    return { count: rows.length, rows };
  }

  /**
   * Per-driver delivery breakdown for the map/driver-list detail panel:
   * total ever assigned, delivered, still pending (in-flight), and failed.
   */
  @Get('drivers/:id/delivery-stats')
  @Roles(Role.ADMIN, Role.DISPATCHER, Role.SECURITY_OFFICER)
  async driverDeliveryStats(@Param('id') id: string) {
    const driver = await this.drivers.findOne({ where: { id } });
    if (!driver) throw new NotFoundException('Driver not found');

    const rows = await this.deliveries
      .createQueryBuilder('d')
      .leftJoin('d.driver', 'dr')
      .select('d.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .where('dr.id = :id', { id })
      .groupBy('d.status')
      .getRawMany<{ status: DeliveryStatus; count: string }>();

    const byStatus = rows.reduce<Record<string, number>>((acc, r) => {
      acc[r.status] = Number(r.count);
      return acc;
    }, {});
    const assigned = Object.values(byStatus).reduce((s, n) => s + n, 0);
    const delivered = byStatus[DeliveryStatus.DELIVERED] ?? 0;
    const failed = byStatus[DeliveryStatus.FAILED] ?? 0;
    // pending = in-flight = everything not yet in a terminal state
    const pending = assigned - delivered - failed;

    return { driverId: id, assigned, delivered, pending, failed, byStatus };
  }

  /**
   * A driver's submitted documents + Terms-of-Service acceptance, for post-approval
   * review by Ops. Read-only; the file bytes are served by GET /documents/:id/file.
   */
  @Get('drivers/:id/documents')
  @Roles(Role.ADMIN, Role.DISPATCHER, Role.SECURITY_OFFICER)
  async driverDocuments(@Param('id') id: string) {
    const driver = await this.drivers.findOne({ where: { id }, relations: { user: true } });
    if (!driver) throw new NotFoundException('Driver not found');
    const docs = await this.documents.find({
      where: { driver: { id } },
      relations: { documentType: true },
      order: { createdAt: 'ASC' },
    });
    const app = await this.applications.findOne({
      where: { driver: { id } },
      order: { submittedAt: 'DESC' },
    });
    const draft = (app?.draft as Record<string, any>) ?? {};
    return {
      driverId: id,
      driver: { name: driver.user?.fullName, phone: driver.user?.phone, email: driver.user?.email, address: driver.address },
      terms: { acceptedAt: draft.termsAcceptedAt ?? null, version: draft.termsVersion ?? null },
      privacy: { acceptedAt: draft.privacyAcceptedAt ?? null, version: draft.privacyVersion ?? null },
      banking: {
        bankName: driver.bankName ?? draft.bankName ?? null,
        branchAddress: driver.branchAddress ?? draft.branchAddress ?? null,
        accountNumber: driver.accountNumber ?? draft.accountNumber ?? null,
        accountType: driver.accountType ?? draft.accountType ?? null,
        swiftCode: driver.swiftCode ?? draft.swiftCode ?? null,
        transitNumber: driver.transitNumber ?? draft.transitNumber ?? null,
      },
      documents: docs.map((d) => ({
        id: d.id,
        key: d.documentType.key,
        name: d.documentType.nameEn,
        status: d.status,
        expiryDate: d.expiryDate,
        issueDate: d.issueDate,
        hasFile: !!d.fileRef,
      })),
    };
  }

  /** Depot day-sheet statistics for a driver (delivery success + mileage). */
  @Get('drivers/:id/day-stats')
  @Roles(Role.ADMIN, Role.DISPATCHER, Role.SECURITY_OFFICER)
  async driverDayStats(@Param('id') id: string) {
    const rows = await this.driverDays.find({ where: { driverId: id }, order: { operationalDate: 'DESC' } });
    const sum = (f: keyof typeof rows[number]) => rows.reduce((a, r) => a + ((r[f] as number) ?? 0), 0);
    const picked = sum('packagesPicked');
    const success = sum('successfulDeliveries');
    const returned = sum('packagesReturned');
    const mileage = rows.reduce((a, r) => a + (r.startMileage != null && r.endMileage != null ? r.endMileage - r.startMileage : 0), 0);
    // completed trips = day-sheets where the driver returned to the depot
    const completed = rows.filter((r) => r.depotReturnAt);
    const trips = completed.map((r) => ({
      operationalDate: r.operationalDate,
      departedAt: r.depotDepartureAt ?? null,
      returnedAt: r.depotReturnAt ?? null,
      packagesPicked: r.packagesPicked ?? null,
      successfulDeliveries: r.successfulDeliveries ?? null,
      packagesReturned: r.packagesReturned ?? null,
      startMileage: r.startMileage ?? null,
      endMileage: r.endMileage ?? null,
      startMileagePhoto: !!r.startMileagePhoto,
      endMileagePhoto: !!r.endMileagePhoto,
      mileage: r.startMileage != null && r.endMileage != null ? Math.round((r.endMileage - r.startMileage) * 10) / 10 : null,
      deliverySuccess: r.packagesPicked ? Math.round(((r.successfulDeliveries ?? 0) / r.packagesPicked) * 100) : null,
    }));
    return {
      days: rows.length,
      tripsCount: completed.length,
      packagesPicked: picked,
      successfulDeliveries: success,
      packagesReturned: returned,
      successRate: picked ? Math.round((success / picked) * 100) : null,
      mileage: Math.round(mileage * 10) / 10,
      trips,
      recent: rows.slice(0, 10).map((r) => ({
        operationalDate: r.operationalDate,
        packagesPicked: r.packagesPicked,
        successfulDeliveries: r.successfulDeliveries,
        packagesReturned: r.packagesReturned,
        startMileage: r.startMileage ?? null,
        endMileage: r.endMileage ?? null,
        startMileagePhoto: !!r.startMileagePhoto,
        endMileagePhoto: !!r.endMileagePhoto,
        mileage: r.startMileage != null && r.endMileage != null ? Math.round((r.endMileage - r.startMileage) * 10) / 10 : null,
        deliverySuccess: r.packagesPicked ? Math.round(((r.successfulDeliveries ?? 0) / r.packagesPicked) * 100) : null,
      })),
    };
  }

  /**
   * Operational dashboard for a period (day / week / month): fleet totals plus a
   * per-driver breakdown, computed from the day-sheets in the window.
   */
  @Get('dashboard')
  @Roles(Role.ADMIN, Role.DISPATCHER, Role.SECURITY_OFFICER)
  async dashboard(@Query('period') period = 'week', @Query('date') date?: string, @Query('groupId') groupId?: string) {
    const end = date ? new Date(`${date}T00:00:00Z`) : new Date();
    const endStr = end.toISOString().slice(0, 10);
    const start = new Date(end);
    if (period === 'day') { /* same day */ }
    else if (period === 'month') start.setUTCDate(start.getUTCDate() - 29);
    else { period = 'week'; start.setUTCDate(start.getUTCDate() - 6); }
    const startStr = start.toISOString().slice(0, 10);

    // optional group filter → restrict to that group's members
    let memberIds: string[] | null = null;
    if (groupId) {
      memberIds = await this.groups.memberIds(groupId);
      if (!memberIds.length) {
        return { period, start: startStr, end: endStr, groupId, totals: { activeDrivers: 0, daySheets: 0, packagesPicked: 0, packagesDelivered: 0, packagesReturned: 0, successRate: null, mileage: 0, onTimeRate: null }, drivers: [] };
      }
    }

    const rows = await this.driverDays.find({
      where: { operationalDate: Between(startStr, endStr), ...(memberIds ? { driverId: In(memberIds) } : {}) },
      relations: { driver: { user: true } },
    });

    const mileageOf = (r: any) => (r.startMileage != null && r.endMileage != null ? r.endMileage - r.startMileage : 0);
    const onTime = (r: any) => (r.plannedArrivalAt && r.depotArrivalAt ? (new Date(r.depotArrivalAt) <= new Date(r.plannedArrivalAt)) : null);

    // per-driver aggregation
    const byDriver = new Map<string, any>();
    for (const r of rows) {
      const id = r.driverId;
      let a = byDriver.get(id);
      if (!a) { a = { driverId: id, name: r.driver?.user?.fullName ?? '—', days: 0, picked: 0, delivered: 0, returned: 0, mileage: 0, onTime: 0, withPlanned: 0 }; byDriver.set(id, a); }
      a.days++;
      a.picked += r.packagesPicked ?? 0;
      a.delivered += r.successfulDeliveries ?? 0;
      a.returned += r.packagesReturned ?? 0;
      a.mileage += mileageOf(r);
      const ot = onTime(r);
      if (ot !== null) { a.withPlanned++; if (ot) a.onTime++; }
    }
    const drivers = [...byDriver.values()].map((a) => ({
      ...a,
      mileage: Math.round(a.mileage * 10) / 10,
      successRate: a.picked ? Math.round((a.delivered / a.picked) * 100) : null,
      onTimeRate: a.withPlanned ? Math.round((a.onTime / a.withPlanned) * 100) : null,
    })).sort((x, y) => y.delivered - x.delivered);

    const totals = drivers.reduce((s, d) => ({
      picked: s.picked + d.picked, delivered: s.delivered + d.delivered, returned: s.returned + d.returned,
      mileage: Math.round((s.mileage + d.mileage) * 10) / 10, onTime: s.onTime + d.onTime, withPlanned: s.withPlanned + d.withPlanned,
    }), { picked: 0, delivered: 0, returned: 0, mileage: 0, onTime: 0, withPlanned: 0 });

    return {
      period, start: startStr, end: endStr,
      totals: {
        activeDrivers: drivers.length,
        daySheets: rows.length,
        packagesPicked: totals.picked,
        packagesDelivered: totals.delivered,
        packagesReturned: totals.returned,
        successRate: totals.picked ? Math.round((totals.delivered / totals.picked) * 100) : null,
        mileage: totals.mileage,
        onTimeRate: totals.withPlanned ? Math.round((totals.onTime / totals.withPlanned) * 100) : null,
      },
      drivers,
    };
  }

  /**
   * Raw day-sheet rows (one per driver-day) for the Excel export, filtered by a
   * date range and optionally by a single driver and/or a driver group. The
   * workbook itself is built client-side (admin app). Admin + dispatcher only.
   */
  @Get('day-sheets/export')
  @Roles(Role.ADMIN, Role.DISPATCHER)
  async daySheetExport(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('driverId') driverId?: string,
    @Query('groupId') groupId?: string,
  ) {
    const today = barbadosDate();
    const fromStr = from || today;
    const toStr = to || today;

    let memberIds: string[] | null = null;
    if (groupId) {
      memberIds = await this.groups.memberIds(groupId);
      if (!memberIds.length) return { from: fromStr, to: toStr, count: 0, totals: emptyExportTotals(), rows: [] };
    }

    const where: any = { operationalDate: Between(fromStr, toStr) };
    if (driverId) where.driverId = driverId;
    else if (memberIds) where.driverId = In(memberIds);

    const rows = await this.driverDays.find({
      where,
      relations: { driver: { user: true, vehicles: true } },
      order: { operationalDate: 'ASC' },
    });

    // driverId -> group names
    const groupList = await this.groups.list();
    const groupsByDriver = new Map<string, string[]>();
    for (const g of groupList as any[]) for (const id of g.driverIds ?? []) {
      const arr = groupsByDriver.get(id) ?? []; arr.push(g.name); groupsByDriver.set(id, arr);
    }

    const hhmm = (d?: Date | null) => (d ? new Date(d).toLocaleTimeString('en-GB', { timeZone: 'America/Barbados', hour: '2-digit', minute: '2-digit', hour12: false }) : null);
    const statusOf = (r: DriverDay) => r.depotReturnAt ? 'completed' : r.depotDepartureAt ? 'departed' : r.depotArrivalAt ? 'checked_in' : 'not_started';
    const mileageOf = (r: DriverDay) => (r.startMileage != null && r.endMileage != null ? Math.round((r.endMileage - r.startMileage) * 10) / 10 : null);
    const deltaOf = (r: DriverDay) => (r.plannedArrivalAt && r.depotArrivalAt ? Math.round((new Date(r.depotArrivalAt).getTime() - new Date(r.plannedArrivalAt).getTime()) / 60000) : null);

    const out = rows.map((r) => ({
      date: r.operationalDate,
      driver: r.driver?.user?.fullName ?? '—',
      phone: r.driver?.user?.phone ?? '',
      vehicle: r.driver?.vehicles?.[0]?.type ?? '',
      plate: r.driver?.vehicles?.[0]?.plate ?? '',
      tier: r.driver?.tier ?? '',
      groups: (groupsByDriver.get(r.driverId) ?? []).join(', '),
      status: statusOf(r),
      plannedArrival: hhmm(r.plannedArrivalAt),
      hubArrival: hhmm(r.depotArrivalAt),
      arrivalDeltaMin: deltaOf(r),
      departure: hhmm(r.depotDepartureAt),
      returned: hhmm(r.depotReturnAt),
      packagesPicked: r.packagesPicked ?? null,
      delivered: r.successfulDeliveries ?? null,
      packagesReturned: r.packagesReturned ?? null,
      successRate: r.packagesPicked ? Math.round(((r.successfulDeliveries ?? 0) / r.packagesPicked) * 100) : null,
      startMileage: r.startMileage ?? null,
      endMileage: r.endMileage ?? null,
      mileage: mileageOf(r),
    }));

    const sum = (f: 'packagesPicked' | 'delivered' | 'packagesReturned') => out.reduce((a, r) => a + (r[f] ?? 0), 0);
    const mileageTotal = Math.round(out.reduce((a, r) => a + (r.mileage ?? 0), 0) * 10) / 10;
    const withPlanned = out.filter((r) => r.arrivalDeltaMin != null);
    const onTime = withPlanned.filter((r) => (r.arrivalDeltaMin ?? 0) <= 0).length;
    const picked = sum('packagesPicked');
    const totals = {
      daySheets: out.length,
      drivers: new Set(rows.map((r) => r.driverId)).size,
      packagesPicked: picked,
      packagesDelivered: sum('delivered'),
      packagesReturned: sum('packagesReturned'),
      successRate: picked ? Math.round((sum('delivered') / picked) * 100) : null,
      mileage: mileageTotal,
      onTimeRate: withPlanned.length ? Math.round((onTime / withPlanned.length) * 100) : null,
    };

    return { from: fromStr, to: toStr, count: out.length, totals, rows: out };
  }

  /**
   * Full export of every registration (application) with all information
   * captured during onboarding, for the admin Excel export. Admin only, since
   * it includes identity and banking details.
   */
  @Get('applications/export')
  @Roles(Role.ADMIN)
  async applicationsExport() {
    const apps = await this.applications.find({
      relations: { driver: { user: true } },
      order: { submittedAt: 'DESC' },
    });
    const rows = apps.map((a) => {
      const d = (a.draft as Record<string, any>) ?? {};
      return {
        reference: a.reference,
        status: a.status,
        submittedAt: a.submittedAt,
        name: a.driver?.user?.fullName ?? a.applicantName ?? d.name ?? '',
        cedula: d.cedula ?? '',
        phone: a.driver?.user?.phone ?? d.phone ?? '',
        email: a.driver?.user?.email ?? d.email ?? '',
        address: d.address ?? '',
        vehicle: a.vehicleType ?? d.vehicle ?? '',
        plate: a.plate ?? d.plate ?? '',
        brand: d.brand ?? '',
        model: d.model ?? '',
        year: d.year ?? '',
        color: d.color ?? '',
        zones: (a.zones?.length ? a.zones : d.zones ?? []).join(', '),
        days: (d.days ?? []).join(', '),
        blocks: (d.blocks ?? []).join(', '),
        documentsUploaded: Object.values(d.docs ?? {}).filter(Boolean).length,
        bankName: a.driver?.bankName ?? d.bankName ?? '',
        branchAddress: a.driver?.branchAddress ?? d.branchAddress ?? '',
        accountNumber: a.driver?.accountNumber ?? d.accountNumber ?? '',
        accountType: a.driver?.accountType ?? d.accountType ?? '',
        transitNumber: a.driver?.transitNumber ?? d.transitNumber ?? '',
        swiftCode: a.driver?.swiftCode ?? d.swiftCode ?? '',
        termsVersion: d.termsVersion ?? '',
        termsAcceptedAt: d.termsAcceptedAt ?? '',
        privacyVersion: d.privacyVersion ?? '',
        privacyAcceptedAt: d.privacyAcceptedAt ?? '',
      };
    });
    return { count: rows.length, rows };
  }

  @Get('applications')
  @Roles(Role.ADMIN, Role.DISPATCHER, Role.SECURITY_OFFICER)
  async listApplications() {
    const list = await this.applications.find({
      relations: { currentStage: true },
      order: { submittedAt: 'DESC' },
    });
    return list.map((a) => ({
      id: a.id,
      reference: a.reference,
      name: a.applicantName,
      status: a.status,
      vehicle: a.vehicleType,
      plate: a.plate,
      zones: a.zones,
      securityChecks: a.securityChecks,
      currentStage: a.currentStage ? { nameEs: a.currentStage.nameEs, nameEn: a.currentStage.nameEn, isSecurity: a.currentStage.isSecurityClearance } : null,
      submittedAt: a.submittedAt,
    }));
  }
}
