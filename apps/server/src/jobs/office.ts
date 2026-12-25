import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rename, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileKind, splitExtension } from '@familycloud/shared/all';
import { eq } from 'drizzle-orm';
import type { AppContext } from '../context';
import { blobs, nodes } from '../db/schema';
import { type PreviewFormat, previewPath } from '../storage/thumbs';

const CONVERT_TIMEOUT_MS = 3 * 60_000;

/**
 * Renders an Office document (Word, Excel, PowerPoint, OpenDocument, RTF) with LibreOffice, so it
 * can be read in the browser without downloading it: a PDF of every document (also the source of
 * its thumbnail), and for spreadsheets an HTML copy that keeps every sheet, number formats,
 * colours and merged cells, which the web viewer shows as a sheet rather than printed pages.
 *
 * Runs in the worker, which has no internet access (so linked content in a document can't be
 * fetched), with a throwaway LibreOffice profile per run (macros stay off, runs can't clash).
 */
export async function makeOfficePreview(ctx: AppContext, blobId: string): Promise<void> {
  const [row] = await ctx.db
    .select({ blob: blobs, name: nodes.name, mimeType: nodes.mimeType })
    .from(blobs)
    .innerJoin(nodes, eq(nodes.blobId, blobs.id))
    .where(eq(blobs.id, blobId))
    .limit(1);
  // Gone, or already rendered by an earlier run of the same job.
  if (row?.blob.previewStatus !== 'pending') return;
  const setStatus = (previewStatus: 'ready' | 'failed') =>
    ctx.db
      .update(blobs)
      .set({ previewStatus })
      .where(eq(blobs.id, blobId))
      .returning({ id: blobs.id });

  const src = await ctx.volumes.readableBlobFile(row.blob);
  const ext = splitExtension(row.name)[1].toLowerCase() || '.bin';
  let work: string | null = null;
  try {
    work = await mkdtemp(path.join(tmpdir(), `fc-office-${blobId}-`));
    // LibreOffice picks the import filter partly from the extension; blobs have none.
    const input = path.join(work, `document${ext}`);
    await symlink(src, input).catch(() => copyFile(src, input));
    const formats: PreviewFormat[] =
      fileKind(row.mimeType, row.name) === 'spreadsheet' ? ['html', 'pdf'] : ['pdf'];
    const outputs: string[] = [];
    for (const format of formats) {
      await runSoffice([
        '--headless',
        '--norestore',
        '--nolockcheck',
        '--nodefault',
        `-env:UserInstallation=file://${path.join(work, 'profile')}`,
        // CSV files from phones and Google Sheets are UTF-8; LibreOffice would guess otherwise.
        ...(ext === '.csv' ? ['--infilter=CSV:44,34,76,1'] : []),
        '--convert-to',
        format === 'html' ? 'html:HTML (StarCalc)' : 'pdf',
        '--outdir',
        work,
        input,
      ]);
      const made = path.join(work, `document.${format}`);
      if (!(await stat(made).catch(() => null)))
        throw new Error(`LibreOffice produced no ${format}`);
      const out = previewPath(ctx.config.cacheDir, blobId, format);
      await mkdir(path.dirname(out), { recursive: true });
      // /tmp and the cache are usually different filesystems: copy, then swap in atomically.
      const tmp = `${out}.${randomUUID()}.tmp`;
      await copyFile(made, tmp);
      await rename(tmp, out);
      outputs.push(out);
    }
    const [still] = await setStatus('ready');
    if (!still) {
      for (const out of outputs) await rm(out, { force: true });
      return;
    }
    await ctx.jobs.send('thumbnail', { blobId }).catch(() => {});
    await ctx.jobs.send('extract-text', { blobId }).catch(() => {});
  } catch (err) {
    if (await ctx.volumes.movedSince(row.blob)) throw err; // retried at its new place
    const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
    ctx.log.warn(
      { err: missing ? undefined : err, blobId },
      missing ? 'LibreOffice is not installed' : 'office preview failed',
    );
    await setStatus('failed');
    await ctx.db.update(blobs).set({ thumbStatus: 'unsupported' }).where(eq(blobs.id, blobId));
  } finally {
    if (work) await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Runs LibreOffice in a process group of its own. Its launcher starts the converter as a child,
 * so a timeout kills the whole group: killing only the launcher left the converter running on
 * its own, with a huge or hostile document keeping a core busy long after the job gave up.
 */
export function runSoffice(args: string[], timeoutMs = CONVERT_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.SOFFICE_BIN ?? 'soffice', args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`LibreOffice stopped with ${signal ?? `exit code ${code}`}`));
    });
  });
}
