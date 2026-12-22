import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { DriverStatus, JwtPayload, Role } from '@sherpa/shared';
import { DriverProfile, User } from '../database/entities';
import { AuditService } from '../audit/audit.service';
import { interviewBlocksEligibility } from '../workflow/eligibility';

const STAFF_ROLES = [Role.ADMIN, Role.DISPATCHER, Role.SECURITY_OFFICER];
export type InterviewDecision = 'eligible' | 'not_eligible';

/**
 * A driver's standing with Ops: who interviewed them (and their eligibility call),
 * whether sign-in is disabled, and whether they are permanently blocked.
 */
@Injectable()
export class DriverStandingService {
  constructor(
    @InjectRepository(DriverProfile) private drivers: Repository<DriverProfile>,
    @InjectRepository(User) private users: Repository<User>,
    private readonly audit: AuditService,
  ) {}

  private async load(driverId: string) {
    const d = await this.drivers.findOne({ where: { id: driverId }, relations: { user: true } });
    if (!d) throw new NotFoundException('Driver not found');
    return d;
  }

  async get(driverId: string) {
    const d = await this.load(driverId);
    const ids = [d.interviewerId, d.blockedById, d.eligibilityOverrideById].filter(Boolean) as string[];
    const people = ids.length ? await this.users.find({ where: { id: In(ids) } }) : [];
    const nameOf = (id?: string | null) => (id ? people.find((u) => u.id === id)?.fullName ?? null : null);
    return {
      driverId: d.id,
      userId: d.user?.id ?? null,
      eligible: d.eligible,
      access: { disabled: !!d.user?.disabledAt, disabledAt: d.user?.disabledAt ?? null, reason: d.user?.disabledReason ?? null },
      blocked: d.blockedAt ? { at: d.blockedAt, reason: d.blockedReason ?? null, by: nameOf(d.blockedById) } : null,
      interview: {
        interviewerId: d.interviewerId ?? null,
        interviewerName: nameOf(d.interviewerId),
        decision: (d.interviewDecision as InterviewDecision | null) ?? null,
        notes: d.interviewNotes ?? null,
        decidedAt: d.interviewedAt ?? null,
      },
      override: d.eligibilityOverrideAt && interviewBlocksEligibility({ ...d, eligibilityOverrideAt: null }) && !interviewBlocksEligibility(d)
        ? { at: d.eligibilityOverrideAt, by: nameOf(d.eligibilityOverrideById) }
        : null,
    };
  }

  /**
   * Record the interviewer and/or their decision.
   * - Any staff role may assign the interviewer (must be an active staff user).
   * - Only the assigned interviewer (or an admin) may record the decision/notes;
   *   the decision sets the driver's eligibility.
   */
  async setInterview(driverId: string, actor: JwtPayload, input: { interviewerId?: string | null; decision?: InterviewDecision | null; notes?: string | null }) {
    const d = await this.load(driverId);
    const before = { interviewerId: d.interviewerId ?? null, decision: d.interviewDecision ?? null, eligible: d.eligible };

    if (input.interviewerId !== undefined && input.interviewerId !== d.interviewerId) {
      if (input.interviewerId) {
        const u = await this.users.findOne({ where: { id: input.interviewerId } });
        if (!u || !STAFF_ROLES.includes(u.role) || !u.active || u.disabledAt) {
          throw new BadRequestException('The interviewer must be an active PasarEx staff user');
        }
      }
      d.interviewerId = input.interviewerId || null;
      // a new interviewer makes their own call
      d.interviewDecision = null;
      d.interviewedAt = null;
    }

    const decides = input.decision !== undefined || input.notes !== undefined;
    if (decides) {
      const isAdmin = actor.role === Role.ADMIN;
      if (!d.interviewerId) throw new BadRequestException('Assign the interviewer first');
      if (!isAdmin && actor.sub !== d.interviewerId) throw new ForbiddenException('Only the assigned interviewer can record the interview result');
      if (input.notes !== undefined) d.interviewNotes = (input.notes ?? '').trim() || null;
      if (input.decision !== undefined) {
        if (input.decision && d.blockedAt) throw new BadRequestException('This driver is permanently blocked');
        d.interviewDecision = input.decision;
        d.interviewedAt = input.decision ? new Date() : null;
        if (input.decision) d.eligible = input.decision === 'eligible';
      }
    }

    await this.drivers.save(d);
    await this.audit.log({
      actorUserId: actor.sub,
      action: 'driver.interview',
      entity: 'DriverProfile',
      entityId: d.id,
      before,
      after: { interviewerId: d.interviewerId ?? null, decision: d.interviewDecision ?? null, eligible: d.eligible },
    });
    return this.get(driverId);
  }

  /** Admin: permanently block a driver for misconduct. Disables sign-in; cannot be undone in the app. */
  async block(driverId: string, actor: JwtPayload, reason: string) {
    const why = (reason ?? '').trim();
    if (why.length < 5) throw new BadRequestException('Please give the reason for the block');
    const d = await this.load(driverId);
    if (d.blockedAt) throw new BadRequestException('Driver is already blocked');
    d.blockedAt = new Date();
    d.blockedReason = why;
    d.blockedById = actor.sub;
    d.eligible = false;
    d.onDuty = false;
    d.status = DriverStatus.OFFDUTY;
    await this.drivers.save(d);
    if (d.user) {
      d.user.disabledAt = d.user.disabledAt ?? new Date();
      d.user.disabledReason = `Blocked: ${why}`;
      d.user.refreshTokenHash = null as any;
      await this.users.save(d.user);
    }
    await this.audit.log({ actorUserId: actor.sub, action: 'driver.blocked', entity: 'DriverProfile', entityId: d.id, after: { blocked: true }, reason: why });
    return this.get(driverId);
  }
}
