export interface StoredFile {
  description?: string | null;
  updatedAt?: string;
  ownerId?: string | null;
  ownerName?: string;
  folderId?: string | null;
  folderName?: string | null;
  permission?: 'OWNER' | 'READER' | 'EDITOR';
  openedAt?: string | null;
  id: string;
  name: string;
  contentType: string;
  sizeBytes: number;
  status: 'PROCESSING' | 'AVAILABLE' | 'FAILED';
  checksum: string | null;
  createdAt: string;
  deletedAt?: string | null;
}

export interface ShareRecipient {
  userId: string;
  username: string | null;
  email: string;
  name: string | null;
}

export interface ResolvedShareRecipient {
  identifier: string;
  recipient: ShareRecipient;
}

export interface StoredFolder {
  description?: string | null;
  storageBytes?: number;
  permission?: 'OWNER' | 'READER' | 'EDITOR';
  id: string;
  name: string;
  ownerId: string;
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ResourceActivity {
  id: string;
  actorName: string;
  action: string;
  detail: string | null;
  createdAt: string;
}

export interface DraggedResource {
  kind: 'files' | 'folders';
  id: string;
  parentId: string | null;
}

export interface FileDropOptions {
  onMove: (resource: DraggedResource, destinationId: string | null) => void;
  folders: StoredFolder[];
  currentFolderId: string | null;
  enabled: boolean;
  onUpload: (files: File[], folderId: string | null) => void;
}

export interface FileDropState {
  isInternalDrag: boolean;
  startDrag: (event: import('react').DragEvent, resource: DraggedResource) => void;
  isDragging: boolean;
  targetFolderId: string | null;
}

export interface FolderContents {
  folder: StoredFolder | null;
  breadcrumbs: StoredFolder[];
  folders: StoredFolder[];
  files: StoredFile[];
}

export interface FileStatusEvent {
  type: 'file.status';
  fileId: string;
  status: 'AVAILABLE' | 'FAILED';
}

export type UploadValidationError = 'tooLarge' | 'empty' | 'invalidName';

export type UploadStatus = 'queued' | 'uploading' | 'confirming' | 'cancelling' | 'cancelled' | 'cancelFailed' | 'uploaded' | 'processing' | 'invalid' | 'failed';

export type UploadResult = 'uploaded' | 'processing';

export type CancellationResult = UploadResult | 'cancelled' | 'failed';

export interface UploadProgress {
  loadedBytes: number;
  totalBytes: number;
}

export type ProgressListener = (progress: UploadProgress) => void;

export interface UploadItem {
  id: string;
  name: string;
  sizeBytes: number;
  loadedBytes: number;
  status: UploadStatus;
  completionWon: boolean;
  destinationName: string;
  error: UploadValidationError | 'requestFailed' | null;
}

export interface UploadJob {
  id: string;
  file: File;
  folderId: string | null;
  destinationName: string;
  operationId: string;
  epoch: number;
  controller: AbortController;
  cancelRequested: boolean;
  cancellation?: Promise<void>;
}

export interface UploadQueueOptions {
  upload: (file: File, signal: AbortSignal, onProgress: ProgressListener, operationId: string, folderId: string | null) => Promise<UploadResult | 'cancelled'>;
  cancelUpload: (operationId: string) => Promise<CancellationResult>;
  onUploaded: (folderId: string | null) => Promise<void>;
  concurrency?: number;
  sizeLimit?: number;
}

export interface UploadQueue {
  getSnapshot: () => UploadItem[];
  getServerSnapshot: () => UploadItem[];
  subscribe: (listener: () => void) => () => void;
  enqueue: (files: File[], folderId?: string | null, destinationName?: string) => void;
  cancel: () => void;
  cancelItem: (id: string) => void;
  retryItem: (id: string) => void;
}

export interface UploadQueueControls {
  conflict: UploadConflict | null;
  resolveConflict: (replace: boolean) => void;
  queue: UploadQueue;
  enqueue: (files: File[], folderId?: string | null, destinationName?: string) => void;
  cancelItem: (id: string) => void;
  retryItem: (id: string) => void;
}

export interface UploadConflict {
  operationId: string;
  name: string;
  conflictId: string;
}

export interface RestoreConflict { path: string; name: string; conflictId: string; }

export interface ResourcePermission {
  userId: string;
  name?: string | null;
  pictureUrl?: string | null;
  email: string;
  username: string | null;
  role: 'READER' | 'EDITOR';
  inherited: boolean;
  sourceId: string;
  sourceName: string;
}

export interface PendingInvitation {
  id: string;
  email: string;
  role: 'READER' | 'EDITOR';
  createdAt: string;
  expiresAt: string;
}

export interface ShareGrantResult {
  status: 'GRANTED' | 'INVITED';
  role: 'READER' | 'EDITOR';
}

export type ItemColor = 'DEFAULT' | 'VIOLET' | 'BLUE' | 'GREEN' | 'YELLOW' | 'ORANGE' | 'RED' | 'PINK' | 'GRAY';
export interface ItemOrganizationPatch { starred?: boolean; shortcut?: boolean; color?: ItemColor; }
export interface ItemPreference {
  id: string;
  kind: 'files' | 'folders';
  starred: boolean;
  shortcut: boolean;
  color: ItemColor;
  file?: StoredFile;
  folder?: StoredFolder;
}
export interface ItemPreferencesControls {
  preferences: ItemPreference[];
  updatePreference: (kind: 'files' | 'folders', id: string, patch: ItemOrganizationPatch) => Promise<void>;
}
export type SortOrder = 'nameAsc' | 'nameDesc' | 'modifiedDesc' | 'modifiedAsc' | 'sizeDesc' | 'sizeAsc';
export interface SortableResource { name: string; createdAt: string; updatedAt?: string; sizeBytes?: number; }

export interface LibrarySnapshot { all: StoredFile[]; recent: StoredFile[]; folders: StoredFolder[]; }
