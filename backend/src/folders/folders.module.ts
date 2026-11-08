import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { SharingModule } from '../sharing/sharing.module';
import { FoldersController } from './folders.controller';
import { FoldersService } from './folders.service';
import { FolderResolver } from './folder.resolver';

@Module({
  imports: [AuthModule, SharingModule],
  controllers: [FoldersController],
  providers: [FoldersService, FolderResolver],
})
export class FoldersModule {}
