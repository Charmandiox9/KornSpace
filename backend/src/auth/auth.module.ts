import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { SharingModule } from '../sharing/sharing.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { SessionCookieGuard } from './session-cookie.guard';
import { SessionJwtGuard } from './session-jwt.guard';

@Module({
  imports: [JwtModule.register({}), SharingModule],
  controllers: [AuthController],
  providers: [AuthService, SessionJwtGuard, SessionCookieGuard],
  exports: [SessionJwtGuard, JwtModule],
})
export class AuthModule {}
