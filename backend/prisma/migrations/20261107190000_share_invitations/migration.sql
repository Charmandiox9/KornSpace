-- Invitaciones de compartición por correo para cuentas que aún no existen.
-- No reescribe migraciones aplicadas ni modifica filas existentes.

-- CreateTable
CREATE TABLE "ShareInvitation" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "role" "FileRole" NOT NULL,
    "fileId" UUID,
    "folderId" UUID,
    "invitedById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShareInvitation_pkey" PRIMARY KEY ("id"),
    -- Cada invitación apunta a exactamente un recurso.
    CONSTRAINT "ShareInvitation_one_resource_check" CHECK (("fileId" IS NULL) <> ("folderId" IS NULL)),
    -- El correo se guarda normalizado para que la unicidad no dependa de mayúsculas.
    CONSTRAINT "ShareInvitation_email_normalized_check" CHECK ("email" = lower(btrim("email")) AND length("email") BETWEEN 3 AND 255),
    -- Una invitación nunca caduca antes de crearse.
    CONSTRAINT "ShareInvitation_expiry_check" CHECK ("expiresAt" > "createdAt")
);

-- CreateIndex
CREATE UNIQUE INDEX "ShareInvitation_fileId_email_key" ON "ShareInvitation"("fileId", "email");
CREATE UNIQUE INDEX "ShareInvitation_folderId_email_key" ON "ShareInvitation"("folderId", "email");
CREATE INDEX "ShareInvitation_email_expiresAt_idx" ON "ShareInvitation"("email", "expiresAt");
CREATE INDEX "ShareInvitation_expiresAt_idx" ON "ShareInvitation"("expiresAt");
CREATE INDEX "ShareInvitation_invitedById_idx" ON "ShareInvitation"("invitedById");

-- AddForeignKey
ALTER TABLE "ShareInvitation" ADD CONSTRAINT "ShareInvitation_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "StoredFile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ShareInvitation" ADD CONSTRAINT "ShareInvitation_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "Folder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ShareInvitation" ADD CONSTRAINT "ShareInvitation_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Un archivo ya no puede quedar sin propietario al borrar una cuenta: la
-- política pasa de SET NULL a RESTRICT. Las filas históricas con ownerId NULL
-- se conservan sin cambios (siguen sin ser visibles para nadie) y no se
-- rescriben; la columna sigue admitiendo NULL sólo por compatibilidad con ellas.
ALTER TABLE "StoredFile" DROP CONSTRAINT "StoredFile_ownerId_fkey";
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
