import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as argon2 from 'argon2';
import * as crypto from 'crypto';
import { AuthTokens, JwtPayload, Role } from '@sherpa/shared';
import { User } from '../database/entities';
import { WhatsAppService } from '../whatsapp/whatsapp.service';
import { env } from '../config/env';

// Driver-initiated reset: the driver WhatsApps this keyword to the business
// number (so the 24h window is open and we may reply with free text).
export const RESET_KEYWORD = 'RESET PASSWORD';
const RESET_RE = /^\W*(reset(\s*(my\s*)?password)?|restablecer(\s*contrase(ñ|n)a)?)\W*$/i;
const RESET_COOLDOWN_MS = 5 * 60 * 1000;

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger('Auth');
  private readonly lastReset = new Map<string, number>(); // phone digits → ms

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly jwt: JwtService,
    private readonly whatsapp: WhatsAppService,
  ) {}

  onModuleInit() {
    this.whatsapp.onInbound((contact, text) => this.handleWhatsAppReset(contact, text));
  }

  /** Public info for the "Forgot password" screen. */
  resetViaWhatsAppInfo() {
    const number = env.notify.whatsappBusinessNumber;
    return { number, digits: number.replace(/\D/g, ''), keyword: RESET_KEYWORD };
  }

  /**
   * Inbound WhatsApp "RESET PASSWORD": only from a phone registered to an active
   * account. Replies with a one-time reset link (valid 1 hour).
   */
  async handleWhatsAppReset(contact: string, text: string): Promise<boolean> {
    if (!RESET_RE.test(text.trim())) return false;
    const digits = (contact || '').replace(/\D/g, '');
    if (!digits) return true;

    const last = this.lastReset.get(digits);
    if (last && Date.now() - last < RESET_COOLDOWN_MS) {
      await this.whatsapp.send(digits, 'PasarEx: a reset link was sent a few minutes ago. Please use that one, or try again in 5 minutes.');
      return true;
    }

    // match on digits only — stored phones may contain +, spaces or dashes
    const matches = await this.users
      .createQueryBuilder('u')
      .where(`regexp_replace(u.phone, '\\D', '', 'g') = :digits`, { digits })
      .getMany();
    const user = matches.length === 1 ? matches[0] : undefined;

    if (!user) {
      this.logger.warn(`WhatsApp reset from unregistered/ambiguous number ${digits} (${matches.length} matches)`);
      await this.whatsapp.send(digits, matches.length > 1
        ? 'PasarEx: we could not reset your password automatically. Please contact PasarEx Ops.'
        : 'PasarEx: this WhatsApp number is not registered with PasarEx. Please send the message from the mobile number you registered with, or contact PasarEx Ops.');
      return true;
    }
    if (user.disabledAt) {
      this.logger.warn(`WhatsApp reset refused for disabled user ${user.id}`);
      await this.whatsapp.send(digits, 'PasarEx: access to this account has been disabled. Please contact PasarEx Ops.');
      return true;
    }
    if (!user.active || !user.passwordHash) {
      await this.whatsapp.send(digits, 'PasarEx: your account is not active yet, so the password cannot be reset. Please contact PasarEx Ops.');
      return true;
    }

    // reply with a one-time reset link (1h) — easier to use than a typed temp password
    const token = crypto.randomBytes(24).toString('hex');
    user.resetToken = token;
    user.resetTokenExpiresAt = new Date(Date.now() + 60 * 60 * 1000);
    await this.users.save(user);
    this.lastReset.set(digits, Date.now());
    this.logger.log(`WhatsApp password reset link for user ${user.id}`);

    const base = env.api.publicBaseUrl.replace(/\/$/, '');
    const link = `${base}${user.role === Role.DRIVER ? '/' : '/ops'}?reset=${token}`;
    await this.whatsapp.send(
      digits,
      `PasarEx: tap the link to set a new password (valid 1 hour):\n\n${link}\n\nIf you did not request this, ignore this message.`,
      undefined,
    );
    return true;
  }

  /** Signed-in user changes their own password (needs the current one). */
  async changePassword(userId: string, current: string, next: string): Promise<{ ok: true }> {
    if (!next || next.length < 6) throw new BadRequestException('New password must be at least 6 characters');
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user?.passwordHash || !(await argon2.verify(user.passwordHash, current ?? ''))) {
      throw new BadRequestException('Current password is incorrect');
    }
    user.passwordHash = await argon2.hash(next);
    await this.users.save(user);
    return { ok: true };
  }

  /**
   * Start a password reset: find the user by phone or email and, if they have a
   * phone, WhatsApp them a reset link. Always returns ok (don't leak accounts).
   */
  async requestReset(username: string): Promise<{ ok: true; sent: boolean }> {
    const id = (username ?? '').trim();
    if (!id) return { ok: true, sent: false };
    const user = await this.users.findOne({ where: [{ phone: id }, { email: id }] });
    if (!user || !user.phone) return { ok: true, sent: false };
    const token = crypto.randomBytes(24).toString('hex');
    user.resetToken = token;
    user.resetTokenExpiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
    await this.users.save(user);
    const base = env.api.publicBaseUrl.replace(/\/$/, '');
    const link = `${base}${user.role === Role.DRIVER ? '' : '/ops'}?reset=${token}`;
    let sent = false;
    try {
      const res = await this.whatsapp.send(user.phone, `PasarEx: reset your password here (valid 1 hour): ${link}`, undefined);
      sent = res.status === 'sent';
    } catch { sent = false; }
    return { ok: true, sent };
  }

  /** Trigger a reset for a specific user id (admin action). Returns whether sent. */
  async requestResetForUser(userId: string): Promise<{ ok: true; sent: boolean; phone?: string }> {
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    if (!user.phone) throw new BadRequestException('User has no phone number on file');
    const r = await this.requestReset(user.phone);
    return { ...r, phone: user.phone };
  }

  /** Admin: set a user's password directly to a typed value (any role). */
  async setPasswordById(userId: string, password: string): Promise<{ ok: true }> {
    if (!password || password.length < 6) throw new BadRequestException('Password must be at least 6 characters');
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    user.passwordHash = await argon2.hash(password);
    user.active = true;
    user.resetToken = null as any;
    user.resetTokenExpiresAt = null as any;
    await this.users.save(user);
    return { ok: true };
  }

  /** Validate a reset token (for the reset form). */
  async getReset(token: string): Promise<{ ok: true; name: string }> {
    const user = await this.users.findOne({ where: { resetToken: token } });
    if (!user || !user.resetTokenExpiresAt || new Date(user.resetTokenExpiresAt) < new Date()) {
      throw new NotFoundException('Reset link is invalid or has expired');
    }
    return { ok: true, name: user.fullName };
  }

  /** Complete a reset: set the new password and consume the token. */
  async resetPassword(token: string, password: string): Promise<{ ok: true }> {
    if (!password || password.length < 6) throw new BadRequestException('Password must be at least 6 characters');
    const user = await this.users.findOne({ where: { resetToken: token } });
    if (!user || !user.resetTokenExpiresAt || new Date(user.resetTokenExpiresAt) < new Date()) {
      throw new NotFoundException('Reset link is invalid or has expired');
    }
    user.passwordHash = await argon2.hash(password);
    user.active = true;
    user.resetToken = null as any; // null (not undefined) so TypeORM clears the column
    user.resetTokenExpiresAt = null as any;
    await this.users.save(user);
    return { ok: true };
  }

  async validateUser(emailOrPhone: string, password: string): Promise<User> {
    const user = await this.users.findOne({
      where: [{ email: emailOrPhone }, { phone: emailOrPhone }],
      relations: { driverProfile: true },
    });
    if (!user || !user.passwordHash || !user.active) {
      throw new UnauthorizedException('Invalid credentials');
    }
    const ok = await argon2.verify(user.passwordHash, password);
    if (!ok) throw new UnauthorizedException('Invalid credentials');
    // only revealed after a correct password, so it doesn't leak which accounts exist
    if (user.disabledAt) throw new UnauthorizedException('Access to this account has been disabled. Please contact PasarEx Ops.');
    return user;
  }

  async login(emailOrPhone: string, password: string): Promise<AuthTokens & { user: any }> {
    const user = await this.validateUser(emailOrPhone, password);
    const tokens = await this.issueTokens(user);
    return { ...tokens, user: this.publicUser(user) };
  }

  async register(input: {
    email?: string;
    phone?: string;
    fullName: string;
    password: string;
    role?: Role;
  }): Promise<AuthTokens & { user: any }> {
    const passwordHash = await argon2.hash(input.password);
    const user = this.users.create({
      email: input.email,
      phone: input.phone,
      fullName: input.fullName,
      role: input.role ?? Role.DRIVER,
      passwordHash,
    });
    await this.users.save(user);
    const tokens = await this.issueTokens(user);
    return { ...tokens, user: this.publicUser(user) };
  }

  async refresh(userId: string, refreshToken: string): Promise<AuthTokens> {
    const user = await this.users.findOne({
      where: { id: userId },
      relations: { driverProfile: true },
    });
    if (!user || !user.refreshTokenHash || user.disabledAt) throw new UnauthorizedException();
    const ok = await argon2.verify(user.refreshTokenHash, refreshToken);
    if (!ok) throw new UnauthorizedException();
    return this.issueTokens(user);
  }

  async logout(userId: string): Promise<void> {
    await this.users.update(userId, { refreshTokenHash: undefined });
  }

  private async issueTokens(user: User): Promise<AuthTokens> {
    const payload: JwtPayload = {
      sub: user.id,
      role: user.role,
      email: user.email,
      driverId: user.driverProfile?.id,
    };
    const accessToken = await this.jwt.signAsync(payload, {
      secret: env.jwt.accessSecret,
      expiresIn: env.jwt.accessTtl,
    });
    const refreshToken = await this.jwt.signAsync(payload, {
      secret: env.jwt.refreshSecret,
      expiresIn: env.jwt.refreshTtl,
    });
    user.refreshTokenHash = await argon2.hash(refreshToken);
    await this.users.save(user);
    return { accessToken, refreshToken };
  }

  publicUser(user: User) {
    return {
      id: user.id,
      email: user.email,
      phone: user.phone,
      fullName: user.fullName,
      role: user.role,
    };
  }
}
