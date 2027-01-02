// Electrode parsing and montage construction edges: reference suffixes, aliases, pairing rules.
import { describe, expect, it } from 'vitest';
import { buildMontages, channelKind, DOUBLE_BANANA, electrodeOf, ELECTRODES, EOG_MAX_HIGHPASS, isEegLike, parseElectrode } from '../src/core/montage';

const sig = (index: number, label: string, extra: Partial<{ unit: string; sampleRate: number }> = {}) =>
  ({ index, label, unit: 'uV', sampleRate: 200, isAnnotation: false, ...extra }) as never;

describe('parseElectrode', () => {
  it('finds the electrode through prefixes, suffixes and padding dots', () => {
    for (const [label, electrode, reference] of [
      ['Fp1', 'FP1', 'REF'], ['EEG Fp1-REF', 'FP1', 'REF'], ['Fp1-LE', 'FP1', 'LE'],
      ['Fc5.', 'FC5', 'REF'], ['C3-A2', 'C3', 'A2'], ['O2-M1', 'O2', 'M1'], ['T7', 'T3', 'REF'],
      ['P8-REF', 'T6', 'REF'], ['fpz', 'FPZ', 'REF'], ['A1', 'A1', 'REF'],
    ] as const) {
      const p = parseElectrode(label);
      expect(p?.electrode, label).toBe(electrode);
      expect(p?.reference, label).toBe(reference);
    }
  });

  it('returns null for bipolar labels, eye channels and non-electrodes', () => {
    for (const label of ['Fpz-Cz', 'EOG left', 'Resp belt', 'Status', 'EEG Annotations', 'SaO2', '']) {
      expect(parseElectrode(label), label).toBeNull();
    }
  });

  it('keeps the file spelling for display while matching canonically', () => {
    expect(parseElectrode('t7..')?.spelling).toBe('t7');
    expect(electrodeOf('EEG T8-REF')).toBe('T4');
  });
});

describe('DOUBLE_BANANA', () => {
  it('is the 18-pair longitudinal montage in order', () => {
    expect(DOUBLE_BANANA.length).toBe(18);
    expect(DOUBLE_BANANA[0]).toEqual(['FP1', 'F7', 'Left temporal']);
    expect(DOUBLE_BANANA[17]).toEqual(['CZ', 'PZ', 'Midline']);
    const groups = new Set(DOUBLE_BANANA.map(([, , g]) => g));
    expect(groups).toEqual(new Set(['Left temporal', 'Right temporal', 'Left parasagittal', 'Right parasagittal', 'Midline']));
  });
});

describe('buildMontages', () => {
  it('does not take C1 to C6 of a lettered BioSemi cap (A1 to D32) for 10-20 electrodes', () => {
    const cap = ['A', 'B', 'C', 'D'].flatMap((l) => Array.from({ length: 32 }, (_, i) => `${l}${i + 1}`));
    const [ref, bip, avg] = buildMontages(cap.map((l, i) => sig(i, l)));
    expect(ref.derivations.length).toBe(128);
    expect(bip.derivations).toEqual([]);
    expect(avg.derivations).toEqual([]);
    expect(avg.note).toContain('by cable');
    // C1 to C6 in a 10-10 set are what they say
    const [, , ten] = buildMontages(['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'A1', 'A2'].map((l, i) => sig(i, l)));
    expect(ten.derivations.length).toBe(6);
  });

  it('recognises a lettered cap without C7, a partial C bank, and prefix, suffix, space and case variants', () => {
    const bank = (l: string, n: number) => Array.from({ length: n }, (_, i) => `${l}${i + 1}`);
    const full = ['A', 'B', 'C', 'D'].flatMap((l) => bank(l, 32));
    const partial = [...bank('A', 32), ...bank('B', 32), ...bank('C', 6)];
    const forms = [
      (l: string) => l,
      (l: string) => `${l}-REF`,
      (l: string) => `EEG ${l}`,
      (l: string) => `EEG ${l}-REF`,
      (l: string) => ` ${l.toLowerCase()} `,
      (l: string) => `EEG ${l} - REF`,
    ];
    for (const labels of [full.filter((l) => l !== 'C7'), partial]) {
      for (const form of forms) {
        const [, , avg] = buildMontages(labels.map((l, i) => sig(i, form(l))));
        expect(avg.derivations, labels.map(form).join(',')).toEqual([]);
        expect(avg.note).toContain('by cable');
      }
    }

    const variant = partial.map((l, i) => [
      `EEG ${l}-REF`,
      `${l}-Ref`,
      ` ${l.toLowerCase()} `,
      `EEG ${l} - REF`,
    ][i % 4]);
    const [, , avg] = buildMontages(variant.map((l, i) => sig(i, l)));
    expect(avg.derivations).toEqual([]);
    expect(avg.note).toContain('by cable');
  });

  it('recognises partial banks whose higher numbers cannot be 10-10 positions', () => {
    const bank = (l: string, n: number) => Array.from({ length: n }, (_, i) => `${l}${i + 1}`);
    for (const labels of [
      bank('C', 32),
      [...bank('F', 32), ...bank('C', 6)],
    ]) {
      const [, , avg] = buildMontages(labels.map((l, i) => sig(i, l)));
      expect(avg.derivations, labels.join(',')).toEqual([]);
      expect(avg.note).toContain('by cable');
    }
  });

  it('counts distinct cable labels across banks and needs five', () => {
    const positions = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6'];
    const four = ['A3', 'B1', 'C7', 'D1'];
    const five = [...four, 'E3'];
    const [, , fourAvg] = buildMontages([...positions, ...four].map((l, i) => sig(i, l)));
    expect(fourAvg.derivations.map((d) => d.label)).toEqual(positions.map((l) => `${l}-Avg`));
    const [, , fiveAvg] = buildMontages([...positions, ...five].map((l, i) => sig(i, l)));
    expect(fiveAvg.derivations).toEqual([]);
    expect(fiveAvg.note).toContain('by cable');
  });

  it('leaves C1 to C6 alone in ordinary 10-10 files with ears or common auxiliary labels', () => {
    const positions = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6'];
    for (const extra of [
      ['A1', 'A2'],
      ['D1', 'E1', 'ECG', 'B1'],
      ['D1', 'E1', 'E2', 'ECG', 'B1'],
      ['D1', 'E1-M2', 'E2-M2', 'ECG', 'B1'],
      ['B1'],
      ['B1', 'B1', 'B1', 'B1'],
    ]) {
      const [, , avg] = buildMontages([...positions, ...extra].map((l, i) => sig(i, l)));
      expect(avg.derivations.map((d) => d.label), extra.join(',')).toEqual(positions.map((l) => `${l}-Avg`));
    }
  });

  it('never reads the full set of true electrode positions as a cable cap', () => {
    const [, , avg] = buildMontages([...ELECTRODES].map((l, i) => sig(i, l)));
    expect(avg.derivations.length).toBeGreaterThan(50);
    expect(avg.note ?? '').not.toContain('by cable');
  });

  it('parses reference suffixes through spaces and case', () => {
    expect(parseElectrode('EEG C1 - REF')?.electrode).toBe('C1');
    expect(parseElectrode(' c1 ref ')?.electrode).toBe('C1');
  });

  it('always offers three montages; referential lists every ordinary signal', () => {
    const [ref, bip, avg] = buildMontages([sig(0, 'Fp1'), sig(1, 'Cz'), sig(2, 'Resp belt', { unit: '', sampleRate: 1 }), { index: 3, label: 'EDF Annotations', unit: '', sampleRate: 0, isAnnotation: true } as never]);
    expect(ref.derivations.map((d) => d.label)).toEqual(['Fp1', 'Cz', 'Resp belt']);
    expect(ref.derivations[2].kind).toBe('other');
    expect(bip.derivations).toEqual([]);
    expect(avg.derivations).toEqual([]);
  });

  it('a pair needs both electrodes on the same rate, unit and reference', () => {
    const labels = ['FP1-REF', 'F7-REF', 'F3-A2', 'C3-REF', 'FP2-REF', 'F8-REF'];
    const [ref, bip] = buildMontages(labels.map((l, i) => sig(i, l)));
    const pairs = bip.derivations.map((d) => d.label);
    expect(pairs).toContain('FP1-F7');
    expect(pairs).toContain('FP2-F8');
    expect(pairs).not.toContain('F3-C3'); // F3 on A2, C3 on REF: the difference would carry A2 - REF
    expect(bip.note).toMatch(/Mixed references \(A2, REF\): 2 pairs are left out/); // F3-C3 and FP1-F3
    expect(bip.derivations.every((d) => d.group)).toBe(true);
    expect(ref.derivations.length).toBe(6);
  });

  it('electrodes sharing a non-REF reference do pair', () => {
    const [, bip] = buildMontages([sig(0, 'F3-A2'), sig(1, 'C3-A2'), sig(2, 'P3-A2'), sig(3, 'O1-A2')]);
    expect(bip.derivations.map((d) => d.label)).toEqual(['F3-C3', 'C3-P3', 'P3-O1']);
  });

  it.each([['uV', 'µV'], ['µV', 'μV'], ['μV', 'uV'], ['uV', 'UV'], ['uV', 'uv'], ['mV', 'mv']])('pairs %s with %s and keeps the active unit', (unit, other) => {
    const [, bip] = buildMontages([sig(0, 'Fp1', { unit }), sig(1, 'F7', { unit: other })]);
    expect(bip.derivations).toMatchObject([{ label: 'Fp1-F7', plus: 0, minus: 1, unit }]);
  });

  it('averages all three microvolt spellings and keeps the recorded units', () => {
    const units = ['uV', 'µV', 'μV'];
    const [ref, , avg] = buildMontages(['Fp1', 'Cz', 'Pz'].map((label, i) => sig(i, label, { unit: units[i] })));
    expect(ref.derivations.map((d) => d.unit)).toEqual(units);
    expect(avg.averageOf).toEqual([0, 1, 2]);
    expect(avg.derivations.map((d) => d.label)).toEqual(['Fp1-Avg', 'Cz-Avg', 'Pz-Avg']);
    expect(avg.derivations.map((d) => d.unit)).toEqual(units);
  });

  it.each([['uV', 'V'], ['uV', 'mV'], ['mV', 'V'], ['mV', 'MV'], ['uV', 'xV'], ['uV', 'uV ']])('keeps %s separate from %s', (unit, other) => {
    const [, bip, avg] = buildMontages([sig(0, 'Fp1', { unit }), sig(1, 'F7', { unit: other }), sig(2, 'Cz', { unit })]);
    expect(bip.derivations).toEqual([]);
    expect(avg.averageOf).toEqual([]);
  });

  it('still matches identical unknown units', () => {
    const [, bip, avg] = buildMontages(['Fp1', 'F7', 'Cz'].map((label, i) => sig(i, label, { unit: 'xV' })));
    expect(bip.derivations.map((d) => d.unit)).toEqual(['xV']);
    expect(avg.averageOf).toEqual([0, 1, 2]);
  });

  it('keeps different rates and references out of a microvolt average', () => {
    const [, , avg] = buildMontages([
      sig(0, 'Fp1'), sig(1, 'F7'), sig(2, 'Cz-A2', { unit: 'µV' }), sig(3, 'Pz', { unit: 'μV', sampleRate: 100 }),
    ]);
    expect(avg.averageOf).toEqual([]);
  });

  it('rate or unit mismatches drop the pair silently', () => {
    const [ , bip] = buildMontages([sig(0, 'FP1-REF'), sig(1, 'F7-REF', { sampleRate: 100 }), sig(2, 'FP2-REF'), sig(3, 'F8-REF', { unit: 'mV' })]);
    expect(bip.derivations).toEqual([]);
  });

  it('the first label for an electrode wins when duplicate leads fit the same leads', () => {
    const [, bip] = buildMontages([sig(0, 'EEG FP1-REF'), sig(1, 'Fp1-REF'), sig(2, 'F7-REF')]);
    const pair = bip.derivations.find((d) => d.label.includes('F7'));
    expect(pair?.plus).toBe(0); // 'EEG FP1-REF' spelling is kept
    expect(pair?.label).toBe('FP1-F7');
  });

  it('uses the duplicate lead that shares the unit and reference of the other leads', () => {
    const [, bip, avg] = buildMontages([
      sig(0, 'Fp1-LE', { unit: 'microvol' }),
      sig(1, 'Fp1-REF'),
      sig(2, 'F7-REF'),
      sig(3, 'C3-REF'),
    ]);
    expect(bip.derivations).toMatchObject([{ label: 'Fp1-F7', plus: 1, minus: 2 }]);
    expect(avg.averageOf).toEqual([1, 2, 3]);
    expect(bip.note).toContain('Fp1-LE');
    expect(avg.note).toContain('Fp1-LE');
  });

  it('keeps the first duplicate lead when its rate still forms a montage row', () => {
    const [, bip, avg] = buildMontages([
      sig(0, 'Fp1-REF', { sampleRate: 64 }),
      sig(1, 'Fp1-REF'),
      sig(2, 'F7-REF'),
      sig(3, 'C3-REF'),
      sig(4, 'F3-REF', { sampleRate: 64 }),
    ]);
    expect(bip.derivations).toMatchObject([{ label: 'Fp1-F3', plus: 0, minus: 4 }]);
    expect(avg.averageOf).toEqual([]);
    expect(avg.note).toContain('2 (Fp1-REF)');
  });


  it('uses the first lead in a unit spelling the old montage code knew', () => {
    const [, bip, avg] = buildMontages([
      sig(0, 'Fp1-LE', { unit: 'microvol' }),
      sig(1, 'Fp1-REF'),
      sig(2, 'F7-REF'),
      sig(3, 'F7-LE', { unit: 'microvol' }),
      sig(4, 'C3-REF'),
      sig(5, 'C3-LE', { unit: 'microvol' }),
    ]);
    expect(bip.derivations).toMatchObject([{ label: 'Fp1-F7', plus: 1, minus: 2 }]);
    expect(avg.averageOf).toEqual([1, 2, 4]);
    expect(avg.note).toContain('1 (Fp1-LE)');
    expect(avg.note).toContain('4 (F7-LE)');
    expect(avg.note).toContain('6 (C3-LE)');
  });

  it('keeps the first old-style duplicate lead even when it fits no other rate', () => {
    const [, bip, avg] = buildMontages([
      sig(0, 'Fp1-REF', { sampleRate: 64 }),
      sig(1, 'F7-REF', { sampleRate: 256 }),
      sig(2, 'C3-REF', { sampleRate: 256 }),
      sig(3, 'P3-REF', { sampleRate: 256 }),
      sig(4, 'Fp1-REF', { sampleRate: 256 }),
    ]);
    expect(bip.derivations).toMatchObject([{ label: 'C3-P3', plus: 2, minus: 3 }]);
    expect(bip.derivations.some((d) => d.label === 'Fp1-F7')).toBe(false);
    expect(avg.averageOf).toEqual([1, 2, 3]);
    expect(avg.note).toContain('5 (Fp1-REF)');
  });

  it('uses the first old-style unit among three duplicate leads', () => {
    const [, bip, avg] = buildMontages([
      sig(0, 'Fp1-LE', { unit: 'microvol', sampleRate: 128 }),
      sig(1, 'Fp1-REF', { sampleRate: 64 }),
      sig(2, 'F7-REF', { sampleRate: 256 }),
      sig(3, 'C3-REF', { sampleRate: 256 }),
      sig(4, 'P3-REF', { sampleRate: 256 }),
      sig(5, 'Fp1-REF', { sampleRate: 256 }),
    ]);
    expect(bip.derivations).toMatchObject([{ label: 'C3-P3', plus: 3, minus: 4 }]);
    expect(avg.averageOf).toEqual([2, 3, 4]);
    expect(avg.note).toContain('1 (Fp1-LE)');
    expect(avg.note).toContain('6 (Fp1-REF)');
  });

  it('does not add a duplicate-lead note for ears or mastoids', () => {
    const [, bip, avg] = buildMontages([
      sig(0, 'Fp1-REF'),
      sig(1, 'F7-REF'),
      sig(2, 'C3-REF'),
      sig(3, 'A1-REF'),
      sig(4, 'A1-LE'),
      sig(5, 'M1-REF'),
      sig(6, 'M1-LE'),
    ]);
    expect(bip.derivations).toMatchObject([{ label: 'Fp1-F7', plus: 0, minus: 1 }]);
    expect(avg.averageOf).toEqual([0, 1, 2]);
    expect(bip.note ?? '').not.toContain('duplicate electrode lead');
    expect(avg.note ?? '').not.toContain('duplicate electrode lead');
  });

  it('average reference needs three electrodes on one reference; ears stay out', () => {
    const two = buildMontages([sig(0, 'Fp1-REF'), sig(1, 'Cz-REF')])[2];
    expect(two.derivations).toEqual([]);
    expect(two.note).toMatch(/at least 3/);
    const withEars = buildMontages([sig(0, 'Fp1-REF'), sig(1, 'Cz-REF'), sig(2, 'Pz-REF'), sig(3, 'A1-REF'), sig(4, 'M2-REF')])[2];
    expect(withEars.averageOf).toEqual([0, 1, 2]); // A1 and M2 excluded
    expect(withEars.derivations.map((d) => d.label)).toEqual(['Fp1-Avg', 'Cz-Avg', 'Pz-Avg']);
  });

  it('ear and mastoid electrodes never form bipolar pairs', () => {
    const [, bip] = buildMontages(DOUBLE_BANANA.flatMap(([a, b]) => [a, b]).filter((v, i, x) => x.indexOf(v) === i).map((l, i) => sig(i, `${l}-REF`)).concat([sig(90, 'A1-REF'), sig(91, 'M2-REF')]));
    expect(bip.derivations.length).toBe(18);
    expect(bip.derivations.every((d) => d.kind === 'eeg')).toBe(true);
  });
});

describe('channel kind boundaries', () => {
  it('EOG_MAX_HIGHPASS is the AASM 0.3 Hz', () => {
    expect(EOG_MAX_HIGHPASS).toBe(0.3);
  });

  it('the 32 Hz floor decides EEG-like rates', () => {
    expect(isEegLike({ unit: 'uV', sampleRate: 32 })).toBe(true);
    expect(isEegLike({ unit: 'uV', sampleRate: 31.9 })).toBe(false);
    expect(channelKind('Cz', 'uV', 31)).toBe('other');
    expect(channelKind('Cz', 'uV', 32)).toBe('eeg');
  });
});

describe('a part of a lettered cap', () => {
  const sig = (index: number, label: string) => ({ index, label, unit: 'uV', sampleRate: 200, isAnnotation: false }) as any;
  const averages = async (labels: string[]) => {
    const { buildMontages } = await import('../src/core/montage');
    return buildMontages(labels.map((l, i) => sig(i, l)))[2].derivations.length;
  };
  it('C1 to C10 are cables', async () => {
    expect(await averages(Array.from({ length: 10 }, (_, i) => `C${i + 1}`))).toBe(0);
    expect(await averages(Array.from({ length: 10 }, (_, i) => `EEG C${i + 1}-REF`))).toBe(0);
  });
  it('caps that have a C7 and a C8 between other electrode names keep their average', async () => {
    expect(await averages(['F3', 'F4', 'C3', 'C4', 'P3', 'P4', 'C7', 'C8'])).toBe(6);
    // the 32 channels of a g.Nautilus
    const cap = 'Fp1 Fp2 AFz F7 F3 Fz F4 F8 FC7 FC3 FCz FC4 FC8 C7 C3 Cz C4 C8 CP7 CP3 CPz CP4 CP8 P7 P3 Pz P4 P8 PO3 POz PO4 Oz';
    expect(await averages(cap.split(' '))).toBe(26);
  });
  it('C1 to C6 alone, or with one odd label, stay electrodes', async () => {
    expect(await averages(['C1', 'C2', 'C3', 'C4', 'C5', 'C6'])).toBe(6);
    expect(await averages(['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'B1', 'D1', 'E1'])).toBe(6);
  });
});


describe('voltage units for channel kind', () => {
  it('counts written-out microvolt units as voltage', () => {
    for (const unit of ['uV', 'µV', 'mV', 'uVolt', 'microvolt', 'microvolts', 'microvol', 'millivol']) {
      expect(isEegLike({ unit, sampleRate: 200 }), unit).toBe(true);
    }
    expect(channelKind('Cz', 'microvolt', 200)).toBe('eeg');
    expect(isEegLike({ unit: '', sampleRate: 200 })).toBe(false);
  });
});
