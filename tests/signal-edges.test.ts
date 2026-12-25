import { expect, it } from 'vitest';
import { Engine, isSleepRecording } from '../src/core';
import { eegSignal, synthSource } from './synth';

it('keeps sleep sensors raw at EEG rates and recognises them alongside EOG', async () => {
  for (const label of ['Submental EMG', 'Nasal Pressure', 'EEG Subment', 'Ment', 'EMGChin']) {
    const sensor = { ...eegSignal(100, [Array(100).fill(1000)]), label };
    const e = await Engine.open(synthSource({ signals: [sensor, { ...eegSignal(100), label: 'EOG' }], records: 1 }));
    const req = { start: 0, duration: 1, width: 200 };
    const raw = (await e.readWindow(req)).channels[0];
    e.setSettings({ filters: { highpass: 1 } });
    const { channels } = await e.readWindow(req);
    expect(channels[0].data[50], label).toBe(raw.data[50]);
    expect(isSleepRecording(channels, false), label).toBe(true);
  }
});
