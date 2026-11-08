import { Field, Float, ObjectType } from '@nestjs/graphql';

/** Metadatos de un archivo. Nunca incluye la clave de S3 ni URLs de descarga. */
@ObjectType('FileMetadata')
export class FileMetadataType {
  @Field() id!: string;
  @Field() name!: string;
  @Field() contentType!: string;
  @Field(() => Float) sizeBytes!: number;
  @Field() status!: string;
  @Field(() => String, { nullable: true }) checksum!: string | null;
  @Field() createdAt!: string;
  @Field(() => String, { nullable: true, description: 'No se incluye en los listados de carpeta.' }) updatedAt!: string | null;
  @Field(() => String, { nullable: true }) ownerId!: string | null;
  @Field(() => String, { nullable: true }) folderId!: string | null;
  @Field({ description: 'Rol efectivo del usuario autenticado: OWNER, EDITOR o READER.' }) permission!: string;
}

@ObjectType('FolderMetadata')
export class FolderMetadataType {
  @Field() id!: string;
  @Field() name!: string;
  @Field() ownerId!: string;
  @Field(() => String, { nullable: true }) parentId!: string | null;
  @Field(() => String, { nullable: true, description: 'Rol efectivo del usuario autenticado: OWNER, EDITOR o READER.' }) permission!: string | null;
  @Field() createdAt!: string;
  @Field() updatedAt!: string;
}

@ObjectType('FolderContents')
export class FolderContentsType {
  @Field(() => FolderMetadataType, { nullable: true, description: 'La carpeta consultada; null en la raíz.' }) folder!: FolderMetadataType | null;
  @Field(() => [FolderMetadataType]) breadcrumbs!: FolderMetadataType[];
  @Field(() => [FolderMetadataType]) folders!: FolderMetadataType[];
  @Field(() => [FileMetadataType]) files!: FileMetadataType[];
}
