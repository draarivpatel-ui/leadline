// TAL (time-stamped annotation list) parsing through whole recordings: multiple texts per stamp,
// durations, malformed bytes, and the record time-keeping rules of EDF+.
import { describe, expect, it } from 'vitest';
import { EdfRecording } from '../src/core/edf/recording';
import { parseTals } from '../src/core/edf/tal';
import { annotationSignal, eegSignal, synthSource } from './synth';

const TAL = (s: string) => new TextEncoder().encode(s);
const openPlus = (tals: string[]) =>
  EdfRecording.open(synthSource({ reserved: 'EDF+C', signals: [eegSignal(2), annotationSignal(tals)], recordCount: tals.length, records: tals.length }));

describe('parseTals on raw bytes', () => {
  it('reads several texts in one stamp and several TALs in one record', () => {
    const r = parseTals(TAL('+1.5\x15' + '0.5\x14\x14first\x14second\x14\x00+3\x14third\x14\x00'), true);
    expect(r.recordOnset).toBe(1.5);
    expect(r.annotations).toEqual([
      { onset: 1.5, duration: 0.5, text: 'first' },
      { onset: 1.5, duration: 0.5, text: 'second' },
      { onset: 3, duration: null, text: 'third' },
    ]);
    expect(r.problems).toEqual([]);
  });

  it('accepts negative onsets and fractional durations', () => {
    const r = parseTals(TAL('-2.25\x15' + '.75\x14x\x14\x00'), true);
    expect(r.annotations[0]).toEqual({ onset: -2.25, duration: 0.75, text: 'x' });
  });

  it('decodes UTF-8 annotation text', () => {
    const r = parseTals(TAL('+0\x14' + 'sleµp stage 2\x14\x00'), true);
    expect(r.annotations[0].text).toBe('sleµp stage 2');
  });

  it('skips empty annotation texts', () => {
    const r = parseTals(TAL('+0\x14\x14\x14\x00'), true);
    expect(r.annotations).toEqual([]);
  });

  it('reports a TAL that never ends, and a malformed onset', () => {
    const r = parseTals(TAL('+0\x14ok\x14\x00abc\x14x\x14\x00'), true);
    expect(r.annotations.map((a) => a.text)).toEqual(['ok']);
    expect(r.problems.some((p) => /onset is malformed/.test(p))).toBe(true);
  });

  it('reports a missing closing separator and a bad duration', () => {
    const r = parseTals(TAL('+0\x14ok\x14\x00+1\x15two\x14x\x14\x00+2\x14no end\x14'), true);
    expect(r.problems.some((p) => /duration is malformed/.test(p))).toBe(true);
    expect(r.problems.some((p) => /closing 0x00/.test(p) || /0x14 separator/.test(p))).toBe(true);
  });

  it('skips bad and empty durations and keeps later TALs', () => {
    const r = parseTals(TAL('+0\x14\x14\x00+1\x15bad\x14broken\x14\x00+2\x15\x14empty\x14\x00+3\x14good\x14\x00'), true);
    expect(r.annotations.map((a) => a.text)).toEqual(['good']);
    expect(r.problems.filter((p) => /duration is malformed/.test(p))).toHaveLength(2);
  });

  it('does not parse a TAL without its closing NUL', () => {
    const r = parseTals(TAL('+2\x14no end\x14'), true);
    expect(r.annotations).toEqual([]);
    expect(r.recordOnset).toBeNull();
    expect(r.problems.some((p) => /closing 0x00/.test(p))).toBe(true);
  });

  it('skips onsets and durations that overflow to Infinity', () => {
    const huge = '9'.repeat(400);
    const r = parseTals(TAL(`+${huge}\x14bad onset\x14\x00+1\x15${huge}\x14bad duration\x14\x00+2\x14good\x14\x00`), true);
    expect(r.annotations.map((a) => a.text)).toEqual(['good']);
    expect(r.problems.some((p) => /onset is not finite/.test(p))).toBe(true);
    expect(r.problems.some((p) => /duration is not finite/.test(p))).toBe(true);
  });

  it('the first empty TAL of the first signal is the record time-keeping stamp', () => {
    const r = parseTals(TAL('+7\x14\x14text\x14\x00'), true);
    expect(r.recordOnset).toBe(7);
    expect(r.annotations.map((a) => a.text)).toEqual(['text']);
    // A first TAL without the empty stamp leaves recordOnset null; a later empty TAL is not timekeeping.
    expect(parseTals(TAL('+1\x14x\x14\x00+7\x14\x14\x00'), true).recordOnset).toBeNull();
    expect(parseTals(TAL('+7\x14\x14\x00'), false).recordOnset).toBeNull();
  });
});

describe('TALs inside a recording', () => {
  it('collects annotations across records and keeps the record onsets', async () => {
    const rec = await openPlus(['+0\x14\x14Went to bed\x14\x00', '+1\x14\x14Sleep stage W\x14\x00']);
    expect(rec.annotations.map((a) => [a.onset, a.text])).toEqual([
      [0, 'Went to bed'],
      [1, 'Sleep stage W'],
    ]);
    expect(Array.from(rec.recordOnsets)).toEqual([0, 1]);
  });

  it('missing time-keeping is assumed contiguous, with one warning', async () => {
    const rec = await openPlus(['+0\x14\x14\x00', '+1\x14note\x14\x00', '\x00\x00']);
    expect(rec.warnings.some((w) => /no time-keeping annotation/.test(w))).toBe(true);
    expect(rec.recordOnsets[2]).toBeCloseTo(2, 9);
    expect(rec.annotations.map((a) => a.text)).toEqual(['note']);
  });

  it('a record starting before the previous one ends fails closed', async () => {
    const p = openPlus(['+0\x14\x14\x00', '+0.5\x14\x14\x00']); // record 2 begins at 0.5 < 1 s
    await expect(p).rejects.toMatchObject({ code: 'BAD_TAL' });
  });

  it('does not use an unterminated stamp as record time in a discontinuous file', async () => {
    const stamp = '+0\x14\x14';
    const sig = { ...annotationSignal([stamp]), spr: 2 };
    const src = synthSource({ reserved: 'EDF+D', signals: [eegSignal(4), sig], recordCount: 1 });
    await expect(EdfRecording.open(src)).rejects.toMatchObject({ code: 'NO_TIMEKEEPING' });
  });

  it('deduplicates repeated TAL problems into the warnings', async () => {
    const bad = 'badstamp\x14x\x14\x00';
    const rec = await openPlus(['+0\x14\x14\x00', bad, bad]);
    const hits = rec.warnings.filter((w) => /onset is malformed/.test(w));
    expect(hits.length).toBe(1);
  });
});

describe('records after the count in the header', () => {
  const open = (reserved: string, tals: string[], recordCount: number) =>
    EdfRecording.open(synthSource({
      reserved,
      signals: [eegSignal(4, tals.map((_, r) => [r, r, r, r])), annotationSignal(tals)],
      recordCount,
      records: tals.length,
    }));
  const at = (t: number, text = '') => `+${t}\x14\x14\x00${text && `+${t}\x14${text}\x14\x00`}`;

  it.each(['EDF+C', 'EDF+D'])('reads the ones whose start times follow in %s', async (reserved) => {
    const rec = await open(reserved, [at(0), at(1), at(2, 'Late')], 1);
    expect(rec.header.recordCount).toBe(3);
    expect(Array.from(rec.recordOnsets)).toEqual([0, 1, 2]);
    expect(rec.annotations.map((a) => a.text)).toEqual(['Late']);
    expect(rec.warnings).toEqual(['The header counts 1 data record, but 3 complete ones were found and read.']);
  });

  it.each(['EDF+C', 'EDF+D'])('stops at the first one that is no record in %s', async (reserved) => {
    // An older recording that was left in the file, and space that was set aside and never written.
    for (const rest of [[at(0, 'Old'), at(1)], ['', '']]) {
      const some = await open(reserved, [at(0), at(1), at(2), ...rest], 2);
      expect(some.header.recordCount).toBe(3);
      expect(some.duration).toBe(3);
      expect(some.annotations).toEqual([]);
      expect(some.warnings[0]).toBe('The header counts 2 data records, but 3 complete ones were found and read.');
      expect(some.warnings[1]).toMatch(/^The file has \d+ bytes after its last data record; they are ignored\.$/);

      const none = await open(reserved, [at(0), at(1), ...rest], 2);
      expect(none.header.recordCount).toBe(2);
      expect(none.warnings).toHaveLength(1);
      expect(none.warnings[0]).toMatch(/they are ignored/);
    }
  });
});
