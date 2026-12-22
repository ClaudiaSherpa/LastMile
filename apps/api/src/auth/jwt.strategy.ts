import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { InjectRepository } from '@nestjs/typeorm';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { Repository } from 'typeorm';
import { JwtPayload } from '@sherpa/shared';
import { env } from '../config/env';
import { User } from '../database/entities';

// Short cache so a disabled user is locked out within seconds without a DB hit on every request.
const ACCESS_CACHE_MS = 15_000;

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  private cache = new Map<string, { disabled: boolean; at: number }>();

  constructor(@InjectRepository(User) private readonly users: Repository<User>) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: env.jwt.accessSecret,
    });
  }

  async validate(payload: JwtPayload): Promise<JwtPayload> {
    if (await this.isDisabled(payload.sub)) throw new UnauthorizedException('Access disabled');
    return {
      sub: payload.sub,
      role: payload.role,
      email: payload.email,
      driverId: payload.driverId,
    };
  }

  private async isDisabled(userId: string): Promise<boolean> {
    const hit = this.cache.get(userId);
    if (hit && Date.now() - hit.at < ACCESS_CACHE_MS) return hit.disabled;
    const u = await this.users.findOne({ where: { id: userId }, select: { id: true, disabledAt: true } });
    const disabled = !u || !!u.disabledAt;
    this.cache.set(userId, { disabled, at: Date.now() });
    return disabled;
  }
}
