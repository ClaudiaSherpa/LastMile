import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import * as argon2 from 'argon2';
import * as crypto from 'crypto';
import { Role } from '@sherpa/shared';
import { DriverProfile, User } from '../database/entities';
import { AuditService } from '../audit/audit.service';
import { env } from '../config/env';

const STAFF_ROLES = [Role.ADMIN, Role.DISPATCHER, Role.SECURITY_OFFICER];

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(DriverProfile) private drivers: Repository<DriverProfile>,
    private readonly audit: AuditService,
  ) {}

  private opsUrl() {
    return `${env.api.publicBaseUrl.replace(/\/$/, '')}/ops`;
  }
  private inviteUrl(token: string) {
    return `${this.opsUrl()}?invite=${token}`;
  }

  /** Admin creates a staff user by phone + role; returns an invite link. */
  async invite(phone: string, role: Role) {
    const clean = (phone ?? '').trim();
    if (!clean) throw new BadRequestException('Phone number required');
    if (!STAFF_ROLES.includes(role)) throw new BadRequestException('Role must be admin, dispatcher or security_officer');
    const existing = await this.users.findOne({ where: { phone: clean } });
    if (existing) throw new BadRequestException('A user with this phone number already exists');

    const inviteToken = crypto.randomBytes(24).toString('hex');
    const user = await this.users.save(
      this.users.create({ phone: clean, role, fullName: '(pending)', active: false, inviteToken }),
    );
    return { id: user.id, phone: clean, role, inviteToken, inviteUrl: this.inviteUrl(inviteToken), opsUrl: this.opsUrl() };
  }

  /** Public: look up a pending invite for the accept form. */
  async getInvite(token: string) {
    const user = await this.users.findOne({ where: { inviteToken: token, active: false } });
    if (!user) throw new NotFoundException('Invite not found or already used');
    return { phone: user.phone, role: user.role };
  }

  /** Public: the invitee completes their profile + sets a password. */
  async acceptInvite(token: string, input: { firstName?: string; lastName?: string; email?: string; password?: string }) {
    const user = await this.users.findOne({ where: { inviteToken: token, active: false } });
    if (!user) throw new NotFoundException('Invite not found or already used');
    const fullName = [input.firstName, input.lastName].map((s) => (s ?? '').trim()).filter(Boolean).join(' ');
    if (!fullName) throw new BadRequestException('Name is required');
    if (!input.password || input.password.length < 6) throw new BadRequestException('Password must be at least 6 characters');
    user.fullName = fullName;
    if (input.email) user.email = input.email.trim();
    user.passwordHash = await argon2.hash(input.password);
    user.active = true;
    user.inviteToken = null as any; // null (not undefined) so TypeORM clears the column
    try {
      await this.users.save(user);
    } catch (e: any) {
      if (e?.code === '23505') throw new BadRequestException('That email is already in use');
      throw e;
    }
    return { ok: true, opsUrl: this.opsUrl() };
  }

  /** Admin: list staff users (non-drivers) with status + pending invite links. */
  async list() {
    const rows = await this.users.find({ where: { role: Not(Role.DRIVER) }, order: { createdAt: 'DESC' } });
    return rows.map((u) => ({
      id: u.id,
      name: u.fullName,
      phone: u.phone,
      email: u.email ?? null,
      role: u.role,
      status: u.disabledAt ? 'disabled' : u.active ? 'active' : 'pending',
      disabledAt: u.disabledAt ?? null,
      disabledReason: u.disabledReason ?? null,
      inviteUrl: u.inviteToken ? this.inviteUrl(u.inviteToken) : null,
      createdAt: u.createdAt,
    }));
  }

  /** Staff users who can be picked as a driver's interviewer (active, not disabled). */
  async staff() {
    const rows = await this.users.find({
      where: { role: In(STAFF_ROLES), active: true, disabledAt: IsNull() },
      order: { fullName: 'ASC' },
    });
    return rows.map((u) => ({ id: u.id, name: u.fullName, role: u.role }));
  }

  /** Admin: disable sign-in for any user (staff or driver). Existing sessions stop within seconds. */
  async disable(id: string, actor: { sub: string }, reason?: string) {
    if (id === actor.sub) throw new BadRequestException('You cannot disable your own access');
    const user = await this.users.findOne({ where: { id } });
    if (!user) throw new NotFoundException('User not found');
    if (user.disabledAt) return { ok: true, disabledAt: user.disabledAt };
    user.disabledAt = new Date();
    user.disabledReason = (reason ?? '').trim() || null;
    user.refreshTokenHash = null as any; // kill refresh — access token is rejected by the JWT guard
    await this.users.save(user);
    await this.audit.log({ actorUserId: actor.sub, action: 'user.access_disabled', entity: 'User', entityId: id, after: { role: user.role }, reason: user.disabledReason ?? undefined });
    return { ok: true, disabledAt: user.disabledAt };
  }

  /** Admin: restore sign-in. Not allowed for a permanently blocked driver. */
  async enable(id: string, actor: { sub: string }) {
    const user = await this.users.findOne({ where: { id } });
    if (!user) throw new NotFoundException('User not found');
    if (user.role === Role.DRIVER) {
      const d = await this.drivers.findOne({ where: { user: { id } } });
      if (d?.blockedAt) throw new BadRequestException('This driver is permanently blocked; access cannot be restored');
    }
    if (!user.disabledAt) return { ok: true };
    user.disabledAt = null;
    user.disabledReason = null;
    await this.users.save(user);
    await this.audit.log({ actorUserId: actor.sub, action: 'user.access_enabled', entity: 'User', entityId: id });
    return { ok: true };
  }

  /** Admin: revoke a pending (not-yet-accepted) invite. */
  async revoke(id: string) {
    const user = await this.users.findOne({ where: { id } });
    if (!user) throw new NotFoundException('User not found');
    if (user.active) throw new BadRequestException('User is already active; cannot revoke');
    await this.users.remove(user);
    return { ok: true };
  }
}
