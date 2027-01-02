import type { EngineClient } from '../core/client';
import { hms } from './time';

function formatOffset(s: number) {
  if (s === 0) return 'same start';
  return `starts ${hms(Math.abs(s))} ${s < 0 ? 'before' : 'after'} the recording`;
}

export async function addAnnotations(eeg: Pick<EngineClient, 'addAnnotationFile'>, sorted: File[], fileNotes: string[]) {
  const added: string[] = [];
  const replaced: string[] = [];
  const failed: string[] = [];
  for (const f of sorted) {
    try {
      const r = await eeg.addAnnotationFile(f, f.name);
      const only = r.timeOnly ? ' Neither file gives its date, so only the times of day were matched.' : '';
      // The engine keeps one set of annotations for a name, so an earlier note about that name is no longer true.
      const earlier = fileNotes.findIndex((note) => note.startsWith(`${f.name}: `));
      if (earlier >= 0) {
        fileNotes.splice(earlier, 1);
        replaced.push(f.name);
      }
      const instead = earlier >= 0 ? ' They replace those added before from a file of this name.' : '';
      const unread = r.signalWarnings?.length ? ` Its signals were not read: ${r.signalWarnings.join(' ')}` : '';
      fileNotes.push(`${f.name}: ${r.added} annotations added, aligned by start time (${formatOffset(r.offset)}).${only}${instead}${unread}`);
      added.push(f.name);
    } catch (e) {
      fileNotes.push(`${f.name} was not added: ${(e as Error).message}`);
      failed.push(f.name);
    }
  }
  const instead = replaced.length ? `, in place of those added before from ${replaced.join(', ')}` : '';
  const success = added.length ? `Added the annotations of ${added.join(', ')}${instead}` : '';
  return failed.length ? `${success ? `${success}. ` : ''}Not added: ${failed.join(', ')}` : success;
}
