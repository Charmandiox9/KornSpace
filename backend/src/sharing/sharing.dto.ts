import { ApiProperty } from '@nestjs/swagger';
import type { FileRole } from '@prisma/client';
import type { GrantResult, InvitationView } from './sharing.types';

export class InvitationDto implements InvitationView {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ description: 'Correo normalizado en minúsculas al que se invitó.' }) email!: string;
  @ApiProperty({ enum: ['READER', 'EDITOR'] }) role!: FileRole;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time', description: 'La invitación caduca a los 30 días y se resuelve al iniciar sesión con ese correo verificado.' }) expiresAt!: string;
}

export class GrantResultDto implements GrantResult {
  @ApiProperty({ enum: ['GRANTED', 'INVITED'], description: 'GRANTED: permiso activo. INVITED: invitación pendiente porque el correo aún no tiene cuenta.' }) status!: 'GRANTED' | 'INVITED';
  @ApiProperty({ enum: ['READER', 'EDITOR'] }) role!: FileRole;
  @ApiProperty({ format: 'uuid', nullable: true, type: String, description: 'Cuenta que recibió el permiso; null si quedó pendiente.' }) userId!: string | null;
  @ApiProperty({ format: 'uuid', nullable: true, type: String }) invitationId!: string | null;
  @ApiProperty({ nullable: true, type: String }) email!: string | null;
  @ApiProperty({ format: 'date-time', nullable: true, type: String }) expiresAt!: string | null;
}
