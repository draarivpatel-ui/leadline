import { expect, it } from 'vitest';
import { addAnnotations } from '../src/app/annotations';
import { Engine } from '../src/core/engine';
import { annotationSignal, eegSignal, synthBytes, synthSource } from './synth';

it('keeps annotations on both sides of a failed import and names the rejected file', async () => {
  const engine = await Engine.open(synthSource({ signals: [eegSignal(4)], recordCount: 2 }));
  const mark = (name: string) => {
    const bytes = synthBytes({ reserved: 'EDF+C', signals: [annotationSignal([`+0\x14\x14${name}\x14\x00`])], recordCount: 1 });
    return new File([bytes.slice()], `${name}.edf`);
  };
  const broken = new File([new Uint8Array(mark('a').size)], 'bad.edf');
  const notes: string[] = [];
  const message = await addAnnotations(engine, [mark('a'), broken, mark('b')], notes);
  expect(engine.annotations().map((a) => a.text)).toEqual(['a', 'b']);
  expect(notes[1]).toMatch(/^bad.edf was not added:/);
  expect(message).toContain('Added the annotations of a.edf, b.edf');
  expect(message).toContain('Not added: bad.edf');
});

it('says that a file replaces the one of the same name, and drops the note about that one', async () => {
  const engine = await Engine.open(synthSource({ signals: [eegSignal(4)], recordCount: 2 }));
  const scoring = (...texts: string[]) =>
    new File([synthBytes({ reserved: 'EDF+C', signals: [annotationSignal([`+0\x14\x14${texts.join('\x14')}\x14\x00`])], recordCount: 1 }).slice()], 'score.edf');
  const notes: string[] = [];
  await addAnnotations(engine, [scoring('a', 'b', 'c')], notes);
  const message = await addAnnotations(engine, [scoring('d', 'e')], notes);
  expect(engine.annotations().map((a) => a.text)).toEqual(['d', 'e']);
  expect(notes).toEqual([expect.stringMatching(/^score\.edf: 2 annotations added.* They replace those added before/)]);
  expect(message).toBe('Added the annotations of score.edf, in place of those added before from score.edf');
});

it('says why the signals of a marked annotation file were not read', async () => {
  const engine = await Engine.open(synthSource({ signals: [eegSignal(4)], recordCount: 2 }));
  const markedBytes = synthBytes({
    reserved: 'EDF+C',
    recordDuration: '5E-10',
    signals: [eegSignal(1, [[0]]), annotationSignal(['+0.2\x14\x14x\x14\x00'])],
    recordCount: 1,
    records: 1,
  });
  const marked = new File([markedBytes.slice()], 'marked.edf');
  const notes: string[] = [];
  await addAnnotations(engine, [marked], notes);
  expect(notes).toHaveLength(1);
  expect(notes[0]).toContain('marked.edf: 1 annotations added');
  expect(notes[0]).toContain('Its signals were not read: In EDF+ and BDF+ files this viewer reads at most 2000000 samples a second.');
  expect(notes[0]).toContain('Signal 1 (EEG Cz) claims 2000000000 samples a second and is left out.');
});
