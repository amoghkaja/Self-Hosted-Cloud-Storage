# Architecture

This document explains how Family Cloud is put together and why. It's written for contributors and for anyone evaluating whether the design fits their needs.

## Goals and constraints

- **Runs on one ordinary home computer**, installed by a non-expert with one script.
- **Family-sized** (a handful to a few dozen people, up to tens of TB, folders with 10k+ files), but with **clean seams** so each part could be scaled independently.
- **Safe with irreplaceable data**: every write is verified, nothing is deleted without a trash period, disks can be replaced without downtime.
- **Reachable from anywhere without opening ports** (Cloudflare Tunnel), which imposes a 100 MB request limit and a 100 s response timeout.

## System overview

```
                        ┌───────────────────────────── host ─────────────────────────────┐
 Browser / phone ──┐    │  docker network "edge"          docker network "internal"      │
 Files-app helper  ├─►  │  cloudflared ──► app :3000 ───────────────► db (PostgreSQL 18) │
 Finder / Windows ─┘    │   (or caddy)     │  API /api/v1  ▲           ▲ jobs (pg-boss)   │
       HTTPS            │                  │  WebDAV /dav  │           │                  │
  Cloudflare edge       │                  │  web app  /   │         worker              │
                        │                  ▼               │   thumbnails, checksums,    │
                        │  /srv/familycloud/volumes/disk1, disk2 … (bind mount, rslave)  │
                        │  /srv/familycloud/cache (thumbnails)                           │
                        └────────────────────────────────────────────────────────────────┘
```

| Component | Responsibility | Scales by |
| --- | --- | --- |
| **app** | HTTP API, WebDAV, serving the web app, streaming file bytes | Stateless apart from short-lived caches; run N replicas behind a load balancer |
| **worker** | CPU-heavy or slow work: thumbnails (sharp, libheif, ffmpeg, poppler), SHA-256 checksums, draining disks, scheduled cleanup | More replicas; pg-boss hands each job to exactly one worker |
| **db** | Accounts, folder tree, sharing, sessions, upload state, audit log, job queue | Vertical first; read replicas for listings |
| **volumes** | File bytes on one or more disks | Add disks; or swap the local blob store for S3-compatible storage |

The worker is a separate process so decoding a 50-megapixel photo or a 4K video never delays API responses.

Two optional containers sit on the `internal` network too: **clamav** (virus scanning) and **collabora** (editing Office files in the browser, [office-editing.md](office-editing.md)). When the editor is set up, the app process opens two more listeners: `:3001` passes browsers through to Collabora at `OFFICE_PUBLIC_URL`'s own address, and `:3002`, never published or routed, is the WOPI host Collabora reads and saves files through (`modules/office`). Saves go through `ingest`, like a network-drive save; one editing session keeps one version.

## Storage model

**The folder tree is data; file contents are opaque blobs.**

- `nodes` is an adjacency list (`parent_id`) of folders and files. A file node points to a `blobs` row.
- A blob lives at `<volume>/blobs/<last-2-hex>/<prev-2-hex>/<uuidv7>` on exactly one volume (`blobs.volume_id`). UUIDv7 starts with a timestamp, so the directory fan-out uses the random tail.
- Names never touch the filesystem, which eliminates path traversal and filename-encoding problems. Rename and move are single-row updates.
- Case-insensitive unique names per folder are enforced by a partial unique index on `(parent_id, lower(name)) WHERE deleted_at IS NULL`. Names are NFC-normalized, so macOS and Windows spellings of "é" compare equal.
- One blob can back several files and versions: an instant upload of bytes the uploader can already see, a copy, or older versions of a file. Each still counts toward its owner's storage. Bytes are deleted only once no file or version points at them (`blobUnused`), and every such deletion runs under the quota lock, so it can't race a new reference.

### Versions

A file's contents change in one place, `replaceContent` (network-drive saves, "Replace" on upload, restoring a version, an editor's save-by-rename over WebDAV). It points the file at the new blob and keeps the old one as a `file_versions` row, newest 50 per file. Versions count toward the owner's storage, expire after the admin's retention period (a nightly job), and the oldest make way automatically when the owner's own upload would otherwise not fit their quota (`withRoomFromVersions`, like Nextcloud). Someone else's upload (through a share or a file request) never clears another person's history. The file keeps its id throughout, so shares, links and album membership survive every save.

### Volumes

A volume is a directory under `/data/volumes` containing a marker file with its ID. The host bind mount uses `propagation: rslave`, so a disk mounted on the host later appears inside the running container.

- **Health:** each volume is probed (marker + `statfs`) at most every 10 s. A missing marker means *offline*, which covers the classic failure where an unmounted disk's empty mount point silently fills the root filesystem.
- **Placement:** a new upload goes to the active, online volume with the most usable space. That's free space minus what the volume keeps free (`keptFree`) minus bytes already promised to in-flight uploads, capped by an optional per-volume limit. A volume marked `landing` that has room comes first, whatever the others have free.
- **A damaged blob** (`damage` set) is still served, since most of a photo is better than none, but never reused: instant upload skips it, so uploading a good copy stores new bytes, and Free up space doesn't list it as a duplicate.
- **Moving a blob** (`moveBlob`): copy it to a temp file on the target, streaming it through SHA-256, fsync, re-hash the copy, rename it into place and fsync the directories, then check that the target is still mounted and has it: writes to an unmounted disk land in the empty folder under it. Only then come row locks, for a moment: lock the target volume's row, check that it's still active and that the blob is still on the source, and flip `volume_id`, noting the source in `moved_from`. After that commits the source is unlinked and `moved_from` cleared. A copy that didn't become the blob's place is deleted. Killed at any point, the row names a complete file; the hourly recovery deletes an original left behind.
- **Slow disks and locks:** a disk can take a minute over one fsync, so none of that happens while holding a lock that requests wait for (a blob's row, the quota lock). No transaction stays open meanwhile either. What keeps two moves of the same blob apart is a lock in the worker's memory (`whileMoving`), since only the worker moves blobs.
- **Drain:** a job moves every blob off a volume, then retires it. It is resumable and idempotent.
- **Landing volumes:** the `move-landed` job moves blobs from them to the others (never to another landing volume), one at a time. A blob that can't be read or written is set aside for half an hour; after three in a row that the target didn't take, the run fails and is retried. When no other volume can take a blob it stops without an error, and the next upload or the hourly recovery tries again. Their free space doesn't count as family capacity, and what waits on them is subtracted from the others' (`familySpace`).
- **Reading while blobs move:** a path is only good until the blob moves, and with a landing volume that's moments after the upload. Readers open files with `openBlob`/`withBlobFile`, which look up the volume again when the file isn't there; once open, a descriptor keeps working. Media jobs, whose tools open the path themselves, check `movedSince` before recording a file as unreadable, and leave it to their retry if it moved.

### Quotas

Usage is tracked in counters on `users` (`used_bytes`, `reserved_bytes`) rather than summed on demand:

1. **Reserve** when an upload starts. One conditional `UPDATE … WHERE used + reserved + n <= quota` under an exclusive advisory lock that also serializes the family-wide cap check. Twenty concurrent uploads can't overshoot (tested).
2. **Commit** when it finishes (`reserved → used`), in the same transaction that creates the node.
3. **Release** on abort or expiry.
4. **Reconcile** nightly: recompute from `nodes` under the same lock and correct any drift.

Uploads into a shared folder are charged to the folder's owner, because the tree is theirs.

## Upload protocol

Built around Cloudflare's limits (100 MB per request, 100 s per response). With `onConflict: "replace"` the commit saves over the folder's file of that name instead of adding "name (1)" (see Versions).

```
POST /uploads {parentId, name, size}      → authorize, reserve quota, pick volume,
                                             create sparse temp file of `size` bytes
PUT  /uploads/:id/chunks/:i  (≤32 MiB)    → stream body to the temp file at i*chunkSize,
                                             verify length, record chunk (idempotent)
     …chunks in any order, 3 in parallel…
     last chunk → atomic uploading→finalizing flip (exactly one request wins),
                  fsync, rename temp → blob path (same filesystem: atomic),
                  one transaction: blob row + node row + usage counters,
                  enqueue checksum + thumbnail jobs
GET  /uploads/:id                          → which chunks the server has (resume)
```

Finalizing is a rename plus one short transaction, so even a 50 GB file completes well inside the proxy timeout. The browser's upload manager retries failed chunks with exponential backoff, waits for the network when offline, and skips chunks the server already has.

WebDAV clients upload a whole file in one `PUT`. That goes through the same reservation path (`uploads/ingest.ts`), streaming straight to a temp file, and is recorded as an upload session. Nightly reconciliation, disk placement and drains therefore see it like any other upload, and the commit only succeeds if nobody cancelled or expired it first.

## Permissions

A single function, `loadAccess(user, node)`, decides everything. In one recursive CTE it walks the node's ancestors and joins any shares for the user:

- the owner of a tree has **owner** access to all of it;
- a share on a folder grants **view** or **edit** on that folder and everything below;
- anything else returns **404**, whether the item doesn't exist or you just can't see it (no existence leaks).

Changing where an item appears (rename, move, trash) needs edit access on its **parent**. So someone you shared a folder with can manage its contents but can't rename or delete the shared folder itself, which lives in your space. Moves across owners are refused because they would silently shift quota. Every write through a share re-checks that edit access inside its transaction (`lockWriteAccess`), with the folder and granting share rows locked, so a revoke lands entirely before or after it. Admins manage accounts and disks but **cannot read anyone's files** (they can issue a password-reset link, which signs the person out and never skips their two-factor sign-in, and both are in the audit log).

Older versions need **edit** access to see, download or restore (they may hold things the owner removed on purpose), and ownership to delete. **Public links** come in two kinds: *view* links reach their own subtree only; *upload* links (file requests) reach nothing at all: every view route refuses them, and an upload through one is tied to the request, re-checked when it commits, capped in size, and stopped the moment the request is revoked.

## Data model

| Table | Purpose |
| --- | --- |
| `users` | Accounts, argon2id password hash, role, quota counters, encrypted TOTP secret, lockout state |
| `sessions` | SHA-256 of session tokens; sliding (30 d) and absolute (90 d) expiry |
| `push_subscriptions` | Browsers that get notifications: address and keys, one per session and gone with it |
| `invites` | Hashed single-use invite tokens with role and quota |
| `nodes` | Folder tree: owner, parent, name, blob, trash state (`deleted_at`, `trash_root_id`) |
| `blobs` | Where bytes live: volume (and the one a move has yet to delete them from), size, SHA-256, thumbnail status, virus scan status, when it was last read again and what was wrong with it (`verified_at`, `damage`) |
| `storage_volumes` | Disks: path, status (active/readonly/draining/retired), limit, reserve, whether new files land there first |
| `upload_sessions`, `upload_chunks` | Resumable upload state (plus "replace" and, for file requests, the link) |
| `shares` | Family shares (view/edit) |
| `share_links` | Public links: token hash + encrypted token (so owners can copy it again), kind (view or file request), optional password, expiry, download limit, request size limit, counters |
| `file_versions` | Earlier contents of files (blob, size, who saved it, when replaced) |
| `stars` | Starred items, per person |
| `password_resets` | Hashed one-time reset links made by admins |
| `recovery_codes` | Hashed single-use two-factor recovery codes |
| `app_passwords` | Per-device WebDAV passwords (hashed) |
| `settings` | Family limit, max file size, trash and version retention, default quota, allowed email domains, branding |
| `alerts` | Problems for admins (a damaged file, a virus, a disk offline, unreadable or full, a backup that failed or is overdue), from when one starts until it's solved; at most one open per kind and file or disk |
| `audit_log` | Sign-ins, admin actions, sharing, deletions (kept a year) |

Migrations are generated by drizzle-kit and applied automatically on start, guarded by an advisory lock so the app and worker can start together.

## Caching

| Layer | What | Policy |
| --- | --- | --- |
| Cloudflare edge | Hashed web assets | `public, max-age=31536000, immutable` |
| Cloudflare edge | API, WebDAV, file content | `private`: never stored at the edge |
| Browser | Thumbnails (URL carries the file's id and version, which changes with its contents) | `private, max-age=31536000, immutable` with the version; `private, no-cache` + ETag → 304 without |
| Browser | File content | `private, no-cache` + ETag → 304 |
| App memory | Session lookups | LRU (10k entries, 30 s), evicted on sign-out, role change or disable |
| App memory | Disk health / free space | 10 s |
| App memory | Settings | 5 s |
| Web app | Server state | TanStack Query (30 s stale time), optimistic rename/move/trash, per-folder invalidation |

Pre-compressed brotli and gzip copies of the web assets are produced at build time and served without runtime compression.

## Background jobs

pg-boss queues live in PostgreSQL (no Redis). Jobs are retried with backoff; recurring ones use pg-boss's cron scheduler. Thumbnail and hash jobs are de-duplicated per file, drains per disk, and one waiting `move-landed` job covers every upload before it, so re-queuing is always safe.

| Job | Trigger |
| --- | --- |
| `thumbnail`, `hash` | After each upload (and re-queued on worker start if missed). A file that isn't as big as what was uploaded gets no checksum: it's recorded as damaged |
| `media-info` | After each photo or video upload: reads when and where it was taken (EXIF, or the video's tags) for album order. The file is never changed |
| `extract-text` | After each PDF, text or Office upload (Office files once their PDF preview exists): stores the document's words (`pdftotext`, or the text itself) in `blob_texts`, indexed for full-text search |
| `drain-volume` | Admin clicks "Move files off & retire"; resumed on worker start |
| `move-landed` | After each upload that went to a landing disk, when one is switched on, and hourly |
| `verify-files` | Daily 01:07: reads stored files again and compares them with their SHA-256, those found damaged before first, then those not read for longest, each about every 30 days. At most 2 hours a night at 10 MB/s; the next night goes on from there. It only reads. Another size or checksum, an unreadable or a missing file is recorded in `blobs.damage`, unless the disk is offline, the file moved or was deleted meanwhile, or none of up to ten other files on that disk can be read either (then it's the disk) |
| `verify-file` | Admin clicks "Check again" on a damaged file |
| `check-health` | Every 10 min and after the file check: opens an alert for each new problem, closes the ones that are solved. How backups went it reads from `cache/backup`, where `scripts/backup-report.sh` leaves one small file per backup and result; like `cache/updates`, nothing in there is trusted |
| `send-alerts` | After each health check, if any device has notifications on. Done by the **app**, since the worker can't reach the internet: sends one message about all alerts nobody was told about yet, and reminds devices whose sign-in is about to end |
| `purge-trash` | Daily 03:17 (items older than the retention period) |
| `purge-versions` | Daily 03:27 (older versions past their retention period) |
| `reconcile-usage` | Daily 03:47 |
| `expire-uploads` | Every 15 min (abandoned or crashed uploads release their reservation; temp files older than 2 days are removed) |
| `cleanup-sessions` | Daily (also old invites and reset links, and audit entries older than a year) |
| `recover-work` | Hourly: re-queues thumbnails, previews, streams, photo dates, document words, checksums and moves off landing disks whose job was lost (and the backlog of files stored before dates and words were read). Every media job does nothing if its work is already done, so a second run is harmless |

## Updates

The app can't update itself: it runs read-only, without the Docker socket. `scripts/update.sh`
does, on the host. It moves the git checkout to the new release, pulls that release's image,
backs up the database with the app stopped and restarts. If the new version crashes on start, it
goes back to the previous version and database.

How it runs is the admin's choice, `UPDATES` in `deploy/.env`, asked by the installer and changed
with `update.sh --updates`:

- `auto` and `notify`: a crontab line runs it every minute as the update helper
  (`update.sh --cron`), under a note saying what it is. Most minutes it decides from file names
  and the clock alone that there's nothing to do. For `auto` it also installs updates at night.
- `manual`: nothing runs by itself; Admin → Overview says so.

The helper shares one folder with the app, `cache/updates`:

```
 Admin → Overview ─► app ─ request-check, request-update-v0.8.0, request-auto-on|off ─┐
                      ▲                                                               ▼
                      └─ status.json, notes.md, update.log ◄─ update.sh --cron (host) ◄─ cache/updates
```

- **What the helper writes:**
  - `status.json`: what the last check found, and the update under way or how the last one went.
  - `notes.md`: the changelog sections since the running version.
  - `update.log`: the end of a failed update's output.
- **What it remembers itself** is in `backups/.update-state`, out of the app's reach.
- **Requests from the app** are empty files whose name is the whole request.
- **How it answers:** within a minute. It installs only the version its own check found, and only
  one that needs no steps by hand and whose image is published.
- **Schedule:** it checks for new versions every 6 hours. With `UPDATES=auto`, it installs them
  once a night, between 04:30 and 05:29 by the computer's clock.
- **Failed versions:** one that crashed on start and was rolled back isn't tried again
  automatically.

The app and the worker run as the host user and can write to that folder, so neither side trusts
what the other leaves there (security report: "Updates asked for from the app").

## Scaling path

The deployment is deliberately single-node. The seams to grow past it, roughly in order:

1. **More app replicas.** The app is stateless. Move the session LRU to Redis (or accept the 30 s revocation window) and put a load balancer in front.
2. **Object storage.** `VolumeManager` and `blobFile()` are the only code that knows blobs are local files. An S3 adapter (presigned downloads, multipart uploads) slots in there.
3. **Database.** Listings and authz are indexed keyset queries. Add read replicas for listings, and partition `audit_log` by time.
4. **Workers.** Add replicas for the media work, on dedicated machines; pg-boss is safe with multiple consumers. Keep `drain-volume`, `move-landed` and `recover-work` on one of them: what keeps two moves of a blob apart is in that process's memory.
5. **Queue.** If job volume outgrows PostgreSQL, swap pg-boss for a dedicated broker behind the `JobQueue` interface.

## Repository layout

See the [README](../README.md#repository-layout). Server features live in `apps/server/src/modules/<feature>/` (routes + service). The API contract is shared from `packages/shared`, so the server validates and the web app types the same Zod schemas.
