import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { IsArray, IsBoolean, IsEnum, IsInt, IsOptional, IsString, Max, Min, MinLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { DriverStatus, Role } from '@sherpa/shared';
import { Roles } from '../auth/decorators';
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
  constructor(private readonly svc: DriverProfileService) {}

  @Get('drivers/:id')
  @Roles(Role.ADMIN, Role.SECURITY_OFFICER)
  get(@Param('id') id: string) {
    return this.svc.get(id);
  }

  @Patch('drivers/:id')
  @Roles(Role.ADMIN, Role.SECURITY_OFFICER)
  update(@Param('id') id: string, @Body() dto: AdminUpdateDriverDto) {
    return this.svc.adminUpdate(id, dto as any);
  }

  // Admin or dispatcher sets a driver's login password directly (no WhatsApp link needed).
  @Post('drivers/:id/set-password')
  @Roles(Role.ADMIN, Role.DISPATCHER)
  setPassword(@Param('id') id: string, @Body() dto: SetDriverPasswordDto) {
    return this.svc.setPassword(id, dto.password);
  }
}
