import type { AlertKind } from '@familycloud/shared/all';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { uuidv7 } from 'uuidv7';

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });

const id = () =>
  uuid('id')
    .primaryKey()
    .$defaultFn(() => uuidv7());
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const bytes = (name: string) => bigint(name, { mode: 'number' });

export const userRole = pgEnum('user_role', ['admin', 'member']);
// Declaration order matters: folders sort before files in listings.
export const nodeType = pgEnum('node_type', ['folder', 'file']);
export const volumeStatus = pgEnum('volume_status', ['active', 'draining', 'readonly', 'retired']);
export const thumbStatus = pgEnum('thumb_status', [
  'none',
  'pending',
  'ready',
  'failed',
  'unsupported',
]);
/**
 * Virus scan of a blob. 'pending' also covers "never scanned" while scanning is off. 'held': sent
 * by a stranger through a file request, and not served until it has been scanned. 'allowed': an
 * admin overrode a finding (a false positive).
 */
export const scanStatus = pgEnum('scan_status', [
  'pending',
  'clean',
  'infected',
  'skipped',
  'held',
  'allowed',
]);
export const streamStatus = pgEnum('stream_status', [
  'none',
  'pending',
  'ready',
  'original',
  'failed',
]);
/** What reading a stored file again found: not the bytes that were stored, no bytes, or no file. */
export const blobDamage = pgEnum('blob_damage', ['changed', 'unreadable', 'missing']);
export const uploadStatus = pgEnum('upload_status', [
  'uploading',
  'finalizing',
  'completed',
  'aborted',
  'expired',
]);
export const sharePermission = pgEnum('share_permission', ['view', 'edit']);
/** A public link lets people see what's shared (view), or only send files into a folder (upload). */
export const shareLinkKind = pgEnum('share_link_kind', ['view', 'upload']);

export const users = pgTable(
  'users',
  {
    id: id(),
    email: text('email').notNull(),
    displayName: text('display_name').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: userRole('role').notNull().default('member'),
    /** Null = unlimited. May be set below usedBytes; uploads are then blocked until usage drops. */
    quotaBytes: bytes('quota_bytes'),
    usedBytes: bytes('used_bytes').notNull().default(0),
    /** Bytes promised to in-flight uploads; counted against quota so parallel uploads cannot overshoot. */
    reservedBytes: bytes('reserved_bytes').notNull().default(0),
    rootNodeId: uuid('root_node_id'),
    totpSecretEnc: text('totp_secret_enc'),
    totpEnabled: boolean('totp_enabled').notNull().default(false),
    /** Last accepted TOTP time-step; codes at or before it are rejected (replay protection). */
    totpLastStep: bigint('totp_last_step', { mode: 'number' }),
    failedLogins: integer('failed_logins').notNull().default(0),
    lockedUntil: ts('locked_until'),
    disabledAt: ts('disabled_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('users_email_key').on(t.email),
    check('users_usage_nonneg', sql`${t.usedBytes} >= 0 AND ${t.reservedBytes} >= 0`),
  ],
);

export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    ip: text('ip'),
    userAgent: text('user_agent'),
    createdAt: ts('created_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    expiresAt: ts('expires_at').notNull(),
    absoluteExpiresAt: ts('absolute_expires_at').notNull(),
  },
  (t) => [
    uniqueIndex('sessions_token_hash_key').on(t.tokenHash),
    index('sessions_user_idx').on(t.userId),
  ],
);

export const invites = pgTable(
  'invites',
  {
    id: id(),
    email: text('email'),
    role: userRole('role').notNull().default('member'),
    quotaBytes: bytes('quota_bytes'),
    tokenHash: text('token_hash').notNull(),
    expiresAt: ts('expires_at').notNull(),
    usedAt: ts('used_at'),
    usedBy: uuid('used_by').references(() => users.id, { onDelete: 'set null' }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('invites_token_hash_key').on(t.tokenHash)],
);

/**
 * One-time links an admin makes so a family member who forgot their password can choose a new
 * one. Only the newest unused link for a person works; tokens are stored hashed.
 */
export const passwordResets = pgTable(
  'password_resets',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    expiresAt: ts('expires_at').notNull(),
    usedAt: ts('used_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('password_resets_token_hash_key').on(t.tokenHash),
    index('password_resets_user_idx').on(t.userId),
  ],
);

export const storageVolumes = pgTable(
  'storage_volumes',
  {
    id: id(),
    name: text('name').notNull(),
    path: text('path').notNull(),
    status: volumeStatus('status').notNull().default('active'),
    capacityLimitBytes: bytes('capacity_limit_bytes'),
    reserveBytes: bytes('reserve_bytes').notNull().default(0),
    /** New files are put here first, then moved to the other disks in the background. */
    landing: boolean('landing').notNull().default(false),
    statusMessage: text('status_message'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('storage_volumes_path_key').on(t.path)],
);

export const blobs = pgTable(
  'blobs',
  {
    id: id(),
    volumeId: uuid('volume_id')
      .notNull()
      .references(() => storageVolumes.id),
    /** Moved off this volume, and the copy there isn't deleted yet (see removeOldCopy). */
    movedFrom: uuid('moved_from').references(() => storageVolumes.id),
    size: bytes('size').notNull(),
    sha256: text('sha256'),
    thumbStatus: thumbStatus('thumb_status').notNull().default('none'),
    /**
     * Videos: a 720p H.264 copy for streaming, in the cache ('ready'); 'original' when the file
     * already streams well everywhere; 'none' for anything that isn't a video.
     */
    streamStatus: streamStatus('stream_status').notNull().default('none'),
    /** Office documents: a PDF rendering for in-browser viewing, in the cache. */
    previewStatus: streamStatus('preview_status').notNull().default('none'),
    /** 'infected' blobs are never served. 'skipped': too big for the scanner. */
    scanStatus: scanStatus('scan_status').notNull().default('pending'),
    /** What the scanner called it, e.g. "Win.Trojan.Agent-123". */
    scanSignature: text('scan_signature'),
    /** When it was last scanned; recent files are scanned again as the virus list grows. */
    scannedAt: ts('scanned_at'),
    /** Photos and videos: whether the date taken and place have been read from the file yet. */
    infoStatus: streamStatus('info_status').notNull().default('none'),
    /**
     * When a photo or video was taken, on the camera's clock (local time where it was taken, no
     * time zone), so photos from everyone on a trip line up by the day and hour they were taken.
     */
    takenAt: timestamp('taken_at', { mode: 'string' }),
    latitude: doublePrecision('latitude'),
    longitude: doublePrecision('longitude'),
    /** Documents: whether their words have been read for search yet (see blobTexts). */
    textStatus: streamStatus('text_status').notNull().default('none'),
    /** When the stored file was last read again and compared with its checksum (see jobs/verify). */
    verifiedAt: ts('verified_at'),
    /** Set while the stored file isn't what was uploaded. Such a blob is never reused. */
    damage: blobDamage('damage'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('blobs_volume_idx').on(t.volumeId),
    index('blobs_verified_idx').on(t.verifiedAt.asc().nullsFirst(), t.id),
    index('blobs_damage_idx').on(t.damage).where(sql`${t.damage} IS NOT NULL`),
    index('blobs_moved_from_idx').on(t.movedFrom).where(sql`${t.movedFrom} IS NOT NULL`),
    // The hourly sweep and the admin page look only at what still waits or was caught.
    index('blobs_scan_idx').on(t.scanStatus).where(sql`${t.scanStatus} IN ('pending', 'infected')`),
  ],
);

/**
 * The words in a document (PDF, Office file or plain text), for search inside files. Language
 * neutral ('simple': no stemming), since a family writes in more than one language. Positions are
 * stripped to keep big documents within the tsvector size limit; only presence is needed.
 */
export const blobTexts = pgTable(
  'blob_texts',
  {
    blobId: uuid('blob_id')
      .primaryKey()
      .references(() => blobs.id, { onDelete: 'cascade' }),
    content: text('content').notNull(),
    words: tsvector('words')
      .notNull()
      .generatedAlwaysAs(sql`strip(to_tsvector('simple'::regconfig, content))`),
  },
  (t) => [index('blob_texts_words_idx').using('gin', t.words)],
);

export const nodes = pgTable(
  'nodes',
  {
    id: id(),
    /** Owner of the tree the node lives in; quota is charged here even for uploads by share grantees. */
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id').references((): AnyPgColumn => nodes.id, { onDelete: 'cascade' }),
    type: nodeType('type').notNull(),
    name: text('name').notNull(),
    blobId: uuid('blob_id').references(() => blobs.id, { onDelete: 'restrict' }),
    size: bytes('size').notNull().default(0),
    mimeType: text('mime_type'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** Who last saved new contents into this file (null: nobody since `createdBy` made it). */
    modifiedBy: uuid('modified_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
    /** Top-most node of the trash operation that removed this node (itself for the trashed item). */
    trashRootId: uuid('trash_root_id'),
  },
  (t) => [
    // Live names are unique per folder, case-insensitively.
    uniqueIndex('nodes_parent_name_key')
      .on(t.parentId, sql`lower(${t.name})`)
      .where(sql`${t.deletedAt} IS NULL`),
    // Exactly one root folder per user.
    uniqueIndex('nodes_owner_root_key').on(t.ownerId).where(sql`${t.parentId} IS NULL`),
    // Keyset pagination for "folders first, then name" in natural order ("IMG_2" before "IMG_10").
    index('nodes_children_idx')
      .on(t.parentId, t.type, sql`(lower(${t.name}) COLLATE "natural")`, t.id)
      .where(sql`${t.deletedAt} IS NULL`),
    index('nodes_trash_root_idx').on(t.trashRootId),
    index('nodes_owner_deleted_idx').on(t.ownerId, t.deletedAt),
    index('nodes_blob_idx').on(t.blobId),
    index('nodes_name_trgm_idx').using('gin', sql`${t.name} gin_trgm_ops`),
    // "Recent": a person's files, newest first.
    index('nodes_owner_recent_idx')
      .on(t.ownerId, t.updatedAt.desc())
      .where(sql`${t.deletedAt} IS NULL AND ${t.type} = 'file'`),
  ],
);

/** Starred (favourite) items, per person. */
export const stars = pgTable(
  'stars',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.nodeId] }), index('stars_node_idx').on(t.nodeId)],
);

/**
 * Earlier contents of a file, kept when it is saved over (network drive, "Replace" on upload,
 * restoring another version). They count toward the file owner's storage and expire after the
 * admin's retention period; blobs they point at are never deleted while they exist.
 */
export const fileVersions = pgTable(
  'file_versions',
  {
    id: id(),
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    blobId: uuid('blob_id')
      .notNull()
      .references(() => blobs.id, { onDelete: 'restrict' }),
    size: bytes('size').notNull(),
    mimeType: text('mime_type'),
    /** When this content was saved, and by whom. */
    modifiedAt: ts('modified_at').notNull(),
    modifiedBy: uuid('modified_by').references(() => users.id, { onDelete: 'set null' }),
    /** When newer content replaced it: retention counts from here. */
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('file_versions_node_idx').on(t.nodeId, t.createdAt),
    index('file_versions_blob_idx').on(t.blobId),
    index('file_versions_created_idx').on(t.createdAt),
  ],
);
export type FileVersionRow = typeof fileVersions.$inferSelect;

export const uploadSessions = pgTable(
  'upload_sessions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Whose quota the reservation is held against (owner of the destination folder). */
    chargeUserId: uuid('charge_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id').notNull(),
    name: text('name').notNull(),
    size: bytes('size').notNull(),
    mimeType: text('mime_type').notNull(),
    chunkSize: integer('chunk_size').notNull(),
    totalChunks: integer('total_chunks').notNull(),
    receivedCount: integer('received_count').notNull().default(0),
    volumeId: uuid('volume_id')
      .notNull()
      .references(() => storageVolumes.id),
    blobId: uuid('blob_id').notNull(),
    nodeId: uuid('node_id'),
    /** Save over a file of the same name in the folder (keeping its old version) instead of "name (1)". */
    replaceExisting: boolean('replace_existing').notNull().default(false),
    /** Sent by someone without an account through this file request. */
    linkId: uuid('link_id').references((): AnyPgColumn => shareLinks.id, { onDelete: 'set null' }),
    status: uploadStatus('status').notNull().default('uploading'),
    expiresAt: ts('expires_at').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('upload_sessions_user_status_idx').on(t.userId, t.status),
    index('upload_sessions_status_expires_idx').on(t.status, t.expiresAt),
  ],
);

export const uploadChunks = pgTable(
  'upload_chunks',
  {
    uploadId: uuid('upload_id')
      .notNull()
      .references(() => uploadSessions.id, { onDelete: 'cascade' }),
    idx: integer('idx').notNull(),
  },
  (t) => [primaryKey({ columns: [t.uploadId, t.idx] })],
);

export const shares = pgTable(
  'shares',
  {
    id: id(),
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    granteeId: uuid('grantee_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    permission: sharePermission('permission').notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('shares_node_grantee_key').on(t.nodeId, t.granteeId),
    index('shares_grantee_idx').on(t.granteeId),
  ],
);

export const shareLinks = pgTable(
  'share_links',
  {
    id: id(),
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    /** AES-GCM encrypted token so the owner can copy the link again later. */
    tokenEnc: text('token_enc').notNull(),
    passwordHash: text('password_hash'),
    kind: shareLinkKind('kind').notNull().default('view'),
    /** File requests: what's being asked for ("Photos from the wedding"). */
    title: text('title'),
    allowDownload: boolean('allow_download').notNull().default(true),
    /** Files downloaded through the link (previews and streaming don't count). */
    downloadCount: integer('download_count').notNull().default(0),
    /** The link stops working after this many downloads. */
    maxDownloads: integer('max_downloads'),
    /** File requests: files received, and their size. */
    uploadCount: integer('upload_count').notNull().default(0),
    uploadBytes: bytes('upload_bytes').notNull().default(0),
    /** File requests: stop taking files past this total (null: only the owner's quota). */
    maxUploadBytes: bytes('max_upload_bytes'),
    expiresAt: ts('expires_at'),
    revokedAt: ts('revoked_at'),
    lastAccessedAt: ts('last_accessed_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('share_links_token_hash_key').on(t.tokenHash),
    index('share_links_node_idx').on(t.nodeId),
  ],
);

/** Per-device passwords for WebDAV clients (Files app helpers, Finder, Windows). Revocable. */
export const appPasswords = pgTable(
  'app_passwords',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** sha256 of a 100-bit random secret (high entropy, so a fast hash is appropriate). */
    tokenHash: text('token_hash').notNull(),
    lastUsedAt: ts('last_used_at'),
    lastUsedIp: text('last_used_ip'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('app_passwords_token_hash_key').on(t.tokenHash),
    index('app_passwords_user_idx').on(t.userId),
  ],
);

/**
 * A file open in the document editor. Its token lets the editor read and save that one file as
 * the person who opened it, and only while their sign-in lasts: signing out (or being signed
 * out) deletes the row with the session.
 */
export const officeSessions = pgTable(
  'office_sessions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    /**
     * The contents this editing session last saved. Saving over them again keeps no version: the
     * file as it was before the session is kept once, not every autosave since.
     */
    savedBlobId: uuid('saved_blob_id'),
    lastUsedAt: ts('last_used_at').notNull().defaultNow(),
    expiresAt: ts('expires_at').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('office_sessions_token_hash_key').on(t.tokenHash),
    index('office_sessions_expires_idx').on(t.expiresAt),
  ],
);

/**
 * Single-use codes for getting past two-factor sign-in without the phone (lost or broken).
 * Stored hashed: they're high-entropy, and every try counts toward the account lockout.
 */
export const recoveryCodes = pgTable(
  'recovery_codes',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: ts('used_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('recovery_codes_user_hash_key').on(t.userId, t.codeHash)],
);

/** WebAuthn passkeys: public keys only, so a database leak reveals nothing that signs in. */
export const passkeys = pgTable(
  'passkeys',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** base64url credential id, as the browser reports it. */
    credentialId: text('credential_id').notNull(),
    /** base64url COSE public key. */
    publicKey: text('public_key').notNull(),
    counter: bigint('counter', { mode: 'number' }).notNull().default(0),
    transports: jsonb('transports').$type<string[]>(),
    /** Synced passkey (iCloud Keychain etc.) rather than one bound to a single device. */
    backedUp: boolean('backed_up').notNull().default(false),
    lastUsedAt: ts('last_used_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('passkeys_credential_id_key').on(t.credentialId),
    index('passkeys_user_idx').on(t.userId),
  ],
);
export type PasskeyRow = typeof passkeys.$inferSelect;

/**
 * Trip albums (the Photos section). An album owns no files itself: each person on the trip gets
 * a folder in their own space ("Trips/<album>"), so their photos count against their own quota
 * and show up in My Files and the network drive too. The album is everything in those folders.
 */
export const albums = pgTable(
  'albums',
  {
    id: id(),
    title: text('title').notNull(),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    endDate: date('end_date', { mode: 'string' }),
    note: text('note'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** Chosen cover photo; falls back to the first photo. */
    coverNodeId: uuid('cover_node_id').references(() => nodes.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('albums_start_idx').on(t.startDate),
    check('albums_dates_check', sql`${t.endDate} IS NULL OR ${t.endDate} >= ${t.startDate}`),
  ],
);
export type AlbumRow = typeof albums.$inferSelect;

/** Who was on the trip: shown on the album and allowed to add photos. */
export const albumPeople = pgTable(
  'album_people',
  {
    albumId: uuid('album_id')
      .notNull()
      .references(() => albums.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.albumId, t.userId] }),
    index('album_people_user_idx').on(t.userId),
  ],
);

/** Each contributor's folder for an album. Deleting the folder removes their photos from it. */
export const albumFolders = pgTable(
  'album_folders',
  {
    albumId: uuid('album_id')
      .notNull()
      .references(() => albums.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    folderId: uuid('folder_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.albumId, t.userId] }),
    uniqueIndex('album_folders_folder_key').on(t.folderId),
  ],
);

/**
 * Hearts and comments on photos in trip albums, seen by everyone who can see the album (the whole
 * family). They go with the photo, or with the person's account.
 */
export const photoHearts = pgTable(
  'photo_hearts',
  {
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.nodeId, t.userId] }),
    index('photo_hearts_user_idx').on(t.userId),
  ],
);

export const photoComments = pgTable(
  'photo_comments',
  {
    id: id(),
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('photo_comments_node_idx').on(t.nodeId, t.createdAt),
    index('photo_comments_user_idx').on(t.userId),
  ],
);

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    ip: text('ip'),
    meta: jsonb('meta').$type<Record<string, unknown>>(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('audit_log_created_idx').on(t.createdAt)],
);

/**
 * Problems an admin should know about, from when one starts until it's solved. `subject` says
 * which file, disk or backup it is about: each has at most one open alert of a kind.
 */
export const alerts = pgTable(
  'alerts',
  {
    id: id(),
    kind: text('kind').$type<AlertKind>().notNull(),
    subject: text('subject').notNull(),
    openedAt: ts('opened_at').notNull().defaultNow(),
    /** When admins got a notification about it, if any of them has those turned on. */
    notifiedAt: ts('notified_at'),
    resolvedAt: ts('resolved_at'),
  },
  (t) => [uniqueIndex('alerts_open_key').on(t.kind, t.subject).where(sql`${t.resolvedAt} IS NULL`)],
);

/** Browsers that get notifications, one per sign-in: signing out, anywhere, ends them. */
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: id(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    /** When it was last told that its sign-in is about to end. */
    remindedAt: ts('reminded_at'),
  },
  (t) => [
    uniqueIndex('push_subscriptions_session_key').on(t.sessionId),
    uniqueIndex('push_subscriptions_endpoint_key').on(t.endpoint),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type NodeRow = typeof nodes.$inferSelect;
export type BlobRow = typeof blobs.$inferSelect;
export type VolumeRow = typeof storageVolumes.$inferSelect;
export type UploadSessionRow = typeof uploadSessions.$inferSelect;
export type ShareLinkRow = typeof shareLinks.$inferSelect;
