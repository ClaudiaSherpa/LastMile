import { Body, Controller, Delete, Get, Param, Post } from '@nestjs/common';
import { IsEmail, IsEnum, IsOptional, IsString, MinLength } from 'class-validator';
import { Role } from '@sherpa/shared';
import { CurrentUser, Public, Roles } from '../auth/decorators';
import { JwtPayload } from '@sherpa/shared';
import { UsersService } from './users.service';
import { AuthService } from '../auth/auth.service';

class InviteDto {
  @IsString() phone: string;
  @IsEnum(Role) role: Role;
}
class AcceptDto {
  @IsOptional() @IsString() firstName?: string;
  @IsOptional() @IsString() lastName?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsString() @MinLength(6) password: string;
}
class DisableDto {
  @IsOptional() @IsString() reason?: string;
}
class SetPasswordDto {
  @IsString() @MinLength(6) password: string;
}

@Controller()
export class UsersController {
  constructor(private readonly users: UsersService, private readonly auth: AuthService) {}

  @Post('users/:id/reset-password')
  @Roles(Role.ADMIN)
  resetPassword(@Param('id') id: string) {
    return this.auth.requestResetForUser(id);
  }

  // Admin sets a staff user's password directly (no WhatsApp link needed).
  @Post('users/:id/set-password')
  @Roles(Role.ADMIN)
  setPassword(@Param('id') id: string, @Body() dto: SetPasswordDto) {
    return this.auth.setPasswordById(id, dto.password);
  }

  @Post('users/invite')
  @Roles(Role.ADMIN)
  invite(@Body() dto: InviteDto) {
    return this.users.invite(dto.phone, dto.role);
  }

  @Get('users')
  @Roles(Role.ADMIN)
  list() {
    return this.users.list();
  }

  // interviewer picker (any staff role can read it)
  @Get('users/staff')
  @Roles(Role.ADMIN, Role.DISPATCHER, Role.SECURITY_OFFICER)
  staff() {
    return this.users.staff();
  }

  @Post('users/:id/disable')
  @Roles(Role.ADMIN)
  disable(@Param('id') id: string, @Body() dto: DisableDto, @CurrentUser() me: JwtPayload) {
    return this.users.disable(id, me, dto.reason);
  }

  @Post('users/:id/enable')
  @Roles(Role.ADMIN)
  enable(@Param('id') id: string, @CurrentUser() me: JwtPayload) {
    return this.users.enable(id, me);
  }

  @Delete('users/:id')
  @Roles(Role.ADMIN)
  revoke(@Param('id') id: string) {
    return this.users.revoke(id);
  }

  // ── public invite-acceptance flow ──
  @Public()
  @Get('users/invite/:token')
  getInvite(@Param('token') token: string) {
    return this.users.getInvite(token);
  }

  @Public()
  @Post('users/invite/:token/accept')
  accept(@Param('token') token: string, @Body() dto: AcceptDto) {
    return this.users.acceptInvite(token, dto);
  }
}
