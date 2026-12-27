import type { AlertKind } from './schemas/health';

/** A problem in one sentence, for the note on every page and for notifications: no names in it. */
export function alertText(kind: AlertKind, count = 1): string {
  const one = count === 1;
  switch (kind) {
    case 'file-damaged':
      return one ? 'A stored file is damaged.' : `${count} stored files are damaged.`;
    case 'virus':
      return one ? 'A virus was found in a file.' : `Viruses were found in ${count} files.`;
    case 'disk-offline':
      return one ? 'A disk is offline.' : `${count} disks are offline.`;
    case 'disk-unreadable':
      return one ? "A disk can't be read." : `${count} disks can't be read.`;
    case 'disk-full':
      return one ? 'A disk is almost full.' : `${count} disks are almost full.`;
    case 'backup-failed':
      return one ? "A backup didn't work." : `${count} backups didn't work.`;
    case 'backup-overdue':
      return "There hasn't been a backup for a while.";
  }
}

/** Where in the app an admin sees more about it. */
export const alertPage = (kind: AlertKind) => (kind === 'virus' ? '/admin?tab=settings' : '/admin');
