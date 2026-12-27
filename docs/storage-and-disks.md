# Disks and storage

Family Cloud has three independent storage controls, all changeable at any time from the admin screen:

| Control | Where | What it does |
| --- | --- | --- |
| **Per-person quota** | Admin → People → Edit | How much one person may store. "Unlimited" is allowed. |
| **Family limit** | Admin → Settings | A cap on everyone combined, e.g. to keep space free for the computer itself. |
| **Disks (volumes)** | Admin → Storage | Where the bytes physically live. Add disks to grow; drain them to retire. |

Files people upload into a folder that is **shared with them** count against the **owner's** quota, not the uploader's. Items in the trash still count until they're deleted for good.

## How files are stored

Each disk is a folder under `/srv/familycloud/volumes/` (for example `disk1`, `disk2`). Inside, files are stored under random IDs (`blobs/ab/cd/<id>`), not their names. The folder structure, names and sharing live in the database. This is what makes renames instant and lets a file move between disks without anything else changing.

Each disk folder contains a small `.familycloud-volume` marker file. If a disk isn't mounted, its folder is empty (no marker), so Family Cloud marks it **offline** instead of accidentally filling up the main disk. Nothing is written to an offline disk.

> Because files aren't stored under their names, don't edit the `volumes/` folders by hand. To get a normal folder tree out (for example to recover files without the app), export it into a folder your user can write to, such as a backup disk mounted at `/mnt/recovery`:
>
> ```bash
> cd deploy && docker compose run --rm -v /mnt/recovery:/export app node dist/cli.js export --out /export
> ```
>
> Each person's files land in `/mnt/recovery/<their email>/`. Add `--email them@example.com` to export one person.

## Adding a disk

1. **Connect the disk** (USB, SATA or NVMe).
2. **Mount it** with the helper, which shows your disks and walks you through it:

   ```bash
   ./scripts/add-disk.sh
   ```

   It refuses the system disk and anything mounted, and never formats unless you type the device path again to confirm. It mounts the disk at `/srv/familycloud/volumes/<name>` and adds it to `/etc/fstab` (with `nofail`, so the machine still boots if the disk is unplugged).

3. **Register it:** Admin → Storage → **Add disk** → choose it → **Add disk**. No restart is needed; the running app sees newly mounted disks immediately.

From then on, each new upload goes to the disk with the most usable free space (or to [the one new files land on](#a-small-fast-disk-in-front-of-a-slow-one), if you choose one). Existing files stay where they are.

If the admin screen says a disk is "on the same disk as disk1", the folder isn't actually a separate disk. You probably created the folder without mounting the drive, so it adds no space.

### Per-disk limits

Admin → Storage → **Limits** on a disk:

- **Maximum family files on this disk:** useful when the disk is shared with other things.
- **Always keep free:** a reserve left untouched. The first disk starts with 5% of its size, at most 10 GB; one you add starts with nothing. A disk that new files land on always keeps at least that 5% free.
- **New files land here first:** see below.
- **Pause new files:** read-only mode. Files stay readable; new uploads go elsewhere.

### A small fast disk in front of a slow one

Some big disks (many USB hard drives, for example) write slowly when a lot arrives at once. If the computer also has a small, fast disk, such as an SSD or the memory card it runs from, new files can land there and move on by themselves: Admin → Storage → **Limits** on the small disk → **New files land here first**.

- Uploads finish at the speed of the small disk. A background job then moves each file to the other disks, one at a time, checking every copy before it deletes the original. Files already on the disk when you turn this on move too.
- Files work the same wherever they are, also while they move. The disk's card shows how much is **waiting to move**.
- A file that doesn't fit on the small disk goes straight to the others, as does everything while it's full, paused or offline.
- When the other disks are offline or full, files stay on the small disk and still work. They move with the next upload once there's room, or within the hour.
- Its space isn't counted as room for the family, since files only pass through.
- Turning it off stops the moving. Files stay where they are, and the disk is an ordinary one again.

The small disk always keeps at least 5% of its size free (at most 10 GB), so that a big batch of uploads can't fill it up. If the system or the database lives there too, set **Always keep free** higher, to leave them room to grow.

> **Until a file has moved, its only copy is on the small disk.** If that disk fails in the meantime, the file is lost, and memory cards wear out sooner than other disks. Usually that's a matter of minutes, but a big batch can wait for hours, and files wait for as long as the other disks are offline or full. [Backups](backup-restore.md) cover what was there when they ran, and can miss a file that moved from one disk to the other just then; the next one has it. Keep the originals on your phone until the card shows nothing waiting.

With no other active disk, there's nowhere to move to: files simply stay, and Admin → Overview says so. Files are never moved *to* a landing disk, so to empty and retire a disk you need another ordinary one.

## Moving everything to another disk, or retiring one

To replace a disk (it's old, too small, or making noises):

1. Add the new disk as above.
2. On the old disk, click **Move files off & retire**.

A background job then, for every file:

- copies it to another disk,
- checks the copy against a SHA-256 checksum,
- switches the file over,
- deletes the original.

Everything stays available the whole time. Downloads that are already running keep going, and new downloads use the new location. Progress shows on the Storage page. When it finishes, the disk is marked **retired** and you can unmount it (`sudo umount /srv/familycloud/volumes/<name>`, then remove its line from `/etc/fstab`).

The move is refused up front if the other disks don't have room. If it's interrupted (restart, power cut), it resumes automatically. Files that couldn't be read are skipped and listed in the worker log; the disk isn't retired until they're resolved.

## Checking files for damage

Disks can lose or change a few bytes without saying so. Every night, Family Cloud reads part of the stored files again and compares each with the checksum taken when it was uploaded, so every file is looked at about once a month (a very large collection takes longer: it reads at most about 70 GB a night, gently, so the disk stays usable).

**Admin → Overview → Health** shows the result, and admins see a note at the top of every page when a file is damaged or a disk is offline, can't be read or is almost full. The check only reads: it never changes or deletes a file. A damaged file can still be opened, as far as that goes, and is read again every night, so the note goes away by itself if the disk only misread it.

To hear about it without opening the app, turn on **Settings → Notifications** on your phone or computer. That needs Family Cloud on an https address, and on an iPhone or iPad, on the home screen. Notifications end with the sign-in on that device (after 30 days without opening the app, or 90 days at most); it gets a reminder 3 days before, and signing in again brings them back.

What to do about a damaged file:

- **Upload it again** from the phone or computer it came from, choosing **Replace**. The good copy is stored on its own, never as a link to the damaged one.
- Or **put it back from your backup**: see [One damaged file](backup-restore.md#one-damaged-file).

More than one damaged file, or a disk that "can't be read", often means the disk or its cable is failing. Check that your backup is up to date first, then move everything to another disk (above).

## The database and thumbnails

- The database lives in `/srv/familycloud/db`. It's small (megabytes to a few GB) but **precious**: without it the file blobs have no names or folders. Back it up; see [backup-restore.md](backup-restore.md).
- Thumbnails live in `/srv/familycloud/cache`. They're rebuilt automatically if lost, so they're safe to exclude from backups.

## Adding disks is not a backup

More disks mean more space, not more safety: each file is stored once. Protect against disk failure with [backups](backup-restore.md), or put the volumes on a mirrored array (e.g. two disks in RAID 1 with `mdadm`, or a ZFS mirror) and add *that* as a volume.
