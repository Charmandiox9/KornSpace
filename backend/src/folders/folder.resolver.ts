import { ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { Args, Context, ID, Query, Resolver } from '@nestjs/graphql';
import type { AuthenticatedRequest } from '../auth/auth-request.types';
import { SessionJwtGuard } from '../auth/session-jwt.guard';
import { FileMetadataType, FolderContentsType, FolderMetadataType } from '../files/file-metadata.graphql';
import { FoldersService } from './folders.service';

/**
 * Consultas GraphQL de carpetas. Delega en FoldersService, que aplica la misma
 * política de autorización que REST; el resolver no toca Prisma ni S3.
 */
@Resolver()
@UseGuards(SessionJwtGuard)
export class FolderResolver {
  constructor(private readonly folders: FoldersService) {}

  @Query(() => FolderContentsType, { description: 'Carpetas y archivos directos de la raíz o de una carpeta accesible.' })
  async folderContents(
    @Context('req') request: AuthenticatedRequest,
    @Args('parentId', { type: () => ID, nullable: true }, new ParseUUIDPipe({ optional: true })) parentId?: string,
  ): Promise<FolderContentsType> {
    const contents = await this.folders.listContents(request.authContext!.userId, parentId ?? null);
    return {
      folder: contents.folder ? { ...contents.folder, permission: contents.folder.permission ?? null } : null,
      breadcrumbs: contents.breadcrumbs.map((crumb) => ({ ...crumb, permission: crumb.permission ?? null })),
      folders: contents.folders.map((folder) => ({ ...folder, permission: folder.permission ?? null })),
      files: contents.files.map((file): FileMetadataType => ({
        id: file.id, name: file.name, contentType: file.contentType, sizeBytes: file.sizeBytes, status: file.status, checksum: file.checksum,
        createdAt: file.createdAt, updatedAt: null, ownerId: file.ownerId ?? null, folderId: contents.folder?.id ?? null, permission: file.permission ?? 'READER',
      })),
    };
  }

  @Query(() => FolderMetadataType, { description: 'Metadatos de una carpeta accesible; un id ajeno responde igual que uno inexistente.' })
  async folder(@Context('req') request: AuthenticatedRequest, @Args('id', { type: () => ID }, new ParseUUIDPipe()) id: string): Promise<FolderMetadataType> {
    const folder = await this.folders.folderMetadata(id, request.authContext!.userId);
    return { ...folder, permission: folder.permission ?? null };
  }
}
