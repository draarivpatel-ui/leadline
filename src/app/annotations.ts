import type { EngineClient } from '../core/client';
import { hms } from './time';

function formatOffset(s: number) {
  if (s === 0) return 'same start';
  return `starts ${hms(Math.abs(s))} ${s < 0 ? 'before' : 'after'} the recording`;
}

export async function addAnnotations(eeg: Pick<EngineClient, 'addAnnotationFile'>, sorted: File[], fileNotes: string[]) {
  const added: string[] = [];
  const failed: string[] = [];
  for (const f of sorted) {
    try {
      const r = await eeg.addAnnotationFile(f, f.name);
      const only = r.timeOnly ? ' Neither file gives its date, so only the times of day were matched.' : '';
      fileNotes.push(`${f.name}: ${r.added} annotations added, aligned by start time (${formatOffset(r.offset)}).${only}`);
      added.push(f.name);
    } catch (e) {
      fileNotes.push(`${f.name} was not added: ${(e as Error).message}`);
      failed.push(f.name);
    }
  }
  const success = added.length ? `Added the annotations of ${added.join(', ')}` : '';
  return failed.length ? `${success ? `${success}. ` : ''}Not added: ${failed.join(', ')}` : success;
}
