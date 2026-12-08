import { ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { Args, Context, ID, Query, Resolver } from '@nestjs/graphql';
import { SessionJwtGuard } from '../auth/session-jwt.guard';
import type { AuthenticatedRequest } from '../auth/auth-request.types';
import { FoldersService } from './folders.service';
import { FolderContentsDto } from './dto/folder-contents.dto';
import { FolderContentsEntity, FolderMetadataEntity } from './entities/folder-contents.entity';
import type { FolderContentsResponse, FolderResponse } from './folder.types';

@Resolver()
@UseGuards(SessionJwtGuard)
export class FoldersResolver {
  constructor(private readonly folders: FoldersService) {}

  @Query(() => FolderContentsEntity)
  folderContents(
    @Context('req') request: AuthenticatedRequest,
    @Args() { parentId, includeFiles }: FolderContentsDto,
  ): Promise<FolderContentsResponse> {
    return this.folders.listContents(request.authContext!.userId, parentId ?? null, includeFiles ?? true);
  }

  @Query(() => FolderMetadataEntity, { description: 'Metadatos de una carpeta accesible; un id ajeno responde igual que uno inexistente.' })
  folder(@Context('req') request: AuthenticatedRequest, @Args('id', { type: () => ID }, new ParseUUIDPipe()) id: string): Promise<FolderResponse> {
    return this.folders.folderMetadata(id, request.authContext!.userId);
  }
}
