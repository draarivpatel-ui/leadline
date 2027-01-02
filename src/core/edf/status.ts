/** BioSemi trigger bits in the 24-bit Status channel of a BDF file. */
import { isOrdinary, type EdfHeader, type SignalHeader } from './header';
import type { EdfRecording, ScanLow16Options } from './recording';

export const BIOSEMI_STATUS_SOURCE = 'BioSemi Status channel';

export interface StatusTrigger {
  /** Time of the first sample that has the value, seconds after the header start. */
  onset: number;
  /** The low 16 bits of the Status channel. */
  value: number;
  /** Set when the first observed sample cannot prove when the value began. */
  uncertain?: 'initial' | 'gap';
}

/**
 * The layout Leadline trusts as a BioSemi Status channel. Anything less certain is left as a plain signal:
 * a 24-bit BDF whose plain header carries 24BIT (BDF+C/D carry their own tag), with a drawable Status as the last
 * signal and the full signed 24-bit digital range. Annotation signals and unused inputs with equal limits do not
 * count here, but a signal left out for its rate does. The sample rate is not part of the test: a converted file can
 * have rates ActiView did not write, and the channel's own rate still gives exact sample times.
 */
export function biosemiStatusSignal(header: EdfHeader): SignalHeader | null {
  if (header.bytesPerSample !== 3) return null;
  if (!header.isPlus && header.reservedField !== '24BIT') return null;
  const inFile = header.signals.filter((s) => !s.isAnnotation && s.digitalMax !== s.digitalMin && s.physicalMax !== s.physicalMin);
  const status = inFile.at(-1);
  if (!status || !isOrdinary(status) || status.label !== 'Status') return null;
  if (inFile.some((s) => s !== status && s.label === 'Status')) return null;
  if (status.digitalMin !== -8388608 || status.digitalMax !== 8388607) return null;
  if (!(status.sampleRate > 0)) return null;
  return status;
}

export interface StatusTriggerScan {
  triggers: StatusTrigger[];
  /** True when another change exists past the kept limit. */
  truncated: boolean;
}

/** The new non-zero trigger values in the whole recording, or none when the layout is not certainly BioSemi. */
export async function readBiosemiStatusTriggers(rec: EdfRecording, options: ScanLow16Options = {}): Promise<StatusTriggerScan> {
  const status = biosemiStatusSignal(rec.header);
  if (!status) return { triggers: [], truncated: false };
  const scan = await rec.scanLow16(status.index, options);
  return { triggers: scan.changes, truncated: scan.truncated };
}
