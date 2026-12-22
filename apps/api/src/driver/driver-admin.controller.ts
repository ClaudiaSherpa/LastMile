import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsOptional, IsString, Max, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { DriverStatus, JwtPayload, Role } from '@sherpa/shared';
import { CurrentUser, Roles } from '../auth/decorators';
import { DriverStandingService, InterviewDecision } from './driver-standing.service';
import { DriverProfileService } from './driver-profile.service';

class VehicleDto {
  @IsOptional() @IsString() type?: any;
  @IsOptional() @IsString() plate?: string;
  @IsOptional() @IsString() brand?: string;
  @IsOptional() @IsString() model?: string;
  @IsOptional() @IsString() color?: string;
  @IsOptional() year?: number | string;
}

class BankingDto {
  @IsOptional() @IsString() bankName?: string;
  @IsOptional() @IsString() branchAddress?: string;
  @IsOptional() @IsString() accountNumber?: string;
  @IsOptional() @IsString() accountType?: string;
  @IsOptional() @IsString() swiftCode?: string;
  @IsOptional() @IsString() transitNumber?: string;
}

class SetDriverPasswordDto {
  @IsString() @MinLength(6) password: string;
}

class InterviewDto {
  // null clears; undefined leaves unchanged
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() interviewerId?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsIn(['eligible', 'not_eligible']) decision?: InterviewDecision | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() notes?: string | null;
}

class BlockDto {
  @IsString() @MinLength(5) reason: string;
}

class AdminUpdateDriverDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() cedula?: string;
  @IsOptional() @ValidateNested() @Type(() => VehicleDto) vehicle?: VehicleDto;
  @IsOptional() @ValidateNested() @Type(() => BankingDto) banking?: BankingDto;
  @IsOptional() @IsArray() @IsString({ each: true }) zones?: string[];
  @IsOptional() @IsArray() @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) days?: number[];
  @IsOptional() @IsArray() @IsString({ each: true }) blocks?: string[];
  @IsOptional() @IsBoolean() securityCleared?: boolean;
  @IsOptional() @IsBoolean() eligible?: boolean;
  @IsOptional() @IsEnum(DriverStatus) status?: DriverStatus;
  @IsOptional() @IsString() rateCardId?: string;
}

/**
 * Ops-side driver record management. Administrators and security officers can
 * view and edit a driver's contact, vehicle, availability, identity and
 * security/eligibility flags. Dispatchers are excluded from editing but may
 * reset a driver's password.
 */
@Controller()
export class DriverAdminController {
  constructor(private readonly svc: DriverProfileService, private readonly standing: DriverStandingService) {}

  @Get('drivers/:id')
  @Roles(Role.ADMIN, Role.SECURITY_OFFICER)
  get(@Param('id') id: string) {
    return this.svc.get(id);
  }

  @Patch('drivers/:id')
  @Roles(Role.ADMIN, Role.SECURITY_OFFICER)
  update(@Param('id') id: string, @Body() dto: AdminUpdateDriverDto, @CurrentUser() me: JwtPayload) {
    return this.svc.adminUpdate(id, dto as any, me);
  }

  // Admin or dispatcher sets a driver's login password directly (no WhatsApp link needed).
  @Post('drivers/:id/set-password')
  @Roles(Role.ADMIN, Role.DISPATCHER)
  setPassword(@Param('id') id: string, @Body() dto: SetDriverPasswordDto) {
    return this.svc.setPassword(id, dto.password);
  }

  // interview record, access + block status
  @Get('drivers/:id/standing')
  @Roles(Role.ADMIN, Role.DISPATCHER, Role.SECURITY_OFFICER)
  getStanding(@Param('id') id: string) {
    return this.standing.get(id);
  }

  @Patch('drivers/:id/interview')
  @Roles(Role.ADMIN, Role.DISPATCHER, Role.SECURITY_OFFICER)
  setInterview(@Param('id') id: string, @Body() dto: InterviewDto, @CurrentUser() me: JwtPayload) {
    return this.standing.setInterview(id, me, dto);
  }

  // permanent block for misconduct — admin only, no unblock route by design
  @Post('drivers/:id/block')
  @Roles(Role.ADMIN)
  block(@Param('id') id: string, @Body() dto: BlockDto, @CurrentUser() me: JwtPayload) {
    return this.standing.block(id, me, dto.reason);
  }
}
