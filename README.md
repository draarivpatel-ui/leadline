# Leadline

[![A frame from the Leadline launch film: a night's sleep stages drawn as a depth chart, with the spectrogram of the whole recording beneath it. Select to watch the film.](docs/launch/poster.jpg)](https://github.com/draarivpatel-ui/leadline/releases/download/v0.1.0/leadline-launch-film-1920x1080.mp4)

[Watch the launch film](https://github.com/draarivpatel-ui/leadline/releases/download/v0.1.0/leadline-launch-film-1920x1080.mp4) (42 s, 1920 x 1080, MP4) · [Try it in your browser](https://aariv.xyz/leadline/) · [Latest release](https://github.com/draarivpatel-ui/leadline/releases/latest)

![A night of Sleep-EDF data: seven signals over 30 seconds, the night's sleep stages drawn as a depth profile, and a spectrogram whose dark low-frequency bands line up with deep sleep](docs/screenshot.png)

## What it does

Leadline is a viewer for EEG and sleep recordings in EDF, EDF+ and BDF that runs entirely in the browser. The file is
read on your computer by a Web Worker and is never uploaded. A lead line is the weighted line sailors dropped to take
a sounding; in EEG, a lead is also a channel. The viewer draws a night's sleep as a depth chart.

- Opens EDF, EDF+ (continuous and discontinuous), BDF and BDF+, including annotation-only EDF+ files such as a
  separately scored hypnogram, which are aligned to the recording by their start times.
- Draws every channel with min/max decimation, so a one-sample spike stays visible at any zoom. Duration windows run
  from 5 s to 5 min; fixed-speed windows follow width. Gain, a 1 s or 30 s epoch grid, drag or arrow keys scroll.
- The **Channels** button shows every row of the current montage with a checkbox, a filter, All and None. With text
  in the filter those buttons act on the listed rows only. Hidden rows are left out of the drawing only: the file,
  average reference, spectrogram, Power, scales, annotations and bad marks are unchanged. The choice belongs to its
  montage; a montage not touched shows every row, and another file shows every row. While rows are hidden the page
  and saved picture say `12 of 64 shown` (with the real counts). Where the full words would take trace room the button
  becomes a small rows button with `12/64` while rows are hidden. Where it sits beside Montage in the display
  settings instead, the closed settings button carries the same short count. When few enough rows are left, each one
  gets more height, as a file with fewer signals does.
- Fixed clinical-style display scales: voltage rows can use 3, 5, 7, 10, 15, 20, 30 or 50 µV/mm and the window
  can use 10, 15, 30 or 60 mm/s. These are CSS screen millimetres, nominal until the screen is measured with a ruler
  in the same device-pixel-ratio context. The + and - gain steps remain; the page and saved picture then name the
  effective sensitivity. A tall wave then runs over the rows beside it, as on paper, and is not cut. Rows with ECG or EKG as a word anywhere or as a numbered lead at the start, and rows whose
  units are missing, unknown or non-voltage, keep automatic fitting; the readout and saved picture count them.
- One row can be made larger or smaller on its own, with its resulting scale shown beside its name when it fits and the cursor is away, or marked bad.
  Bad rows stay in place, are drawn more quietly and are left out of Power comparisons and the average reference;
  the panel says so. A mark on one electrode also marks the bipolar pairs using it. These choices last for the open
  page only. One action resets every row scale while the shared gain keeps working.
- High-pass, low-pass and 50/60 Hz notch filters, all zero phase, matching SciPy (`sosfiltfilt`, `filtfilt`).
  They apply to EEG only: respiration, temperature, event, EMG, ECG and other slow or non-voltage channels are
  drawn as recorded, EOG keeps a high-pass of at most 0.3 Hz, and a row drawn without some filter is tagged on
  its label. Sleep recordings open at 0.3 to 35 Hz, other EEG at 1 to 70 Hz.
- Montages: as recorded, bipolar double banana, average reference, built from the electrode labels. Electrodes
  on different references are never subtracted from each other, and the page says what was left out. BioSemi ABC
  cable labels are recognised through case, spaces, a leading `EEG ` and common reference suffixes. The clear
  labels are `A3` to `A32`, `C7` and up, numbered `B`, `D`, `E`, `G` and `H` labels, and numbered `F` labels outside
  the true 10-10 `F` positions. Five clear labels, or four from `C7` up, are needed before the ambiguous `C1` to `C6`
  are read as cable names, so neither a cap with a `C7` and a `C8` between electrode names nor a `B1`, `D1`, `E1`, `E2` set
  of auxiliary channels triggers the rule on its own. A file
  containing nothing but `C1` to `C6` cannot be told from a true 10-10 file. Lettered cap files, including
  64-channel files such as `A1` to `B32`, receive no average reference; Leadline does not map those labels to
  positions.
- Annotations as magenta marks and a list; sleep stages as a depth profile of the whole night that doubles as the
  navigator (deep sleep is literally deep). BioSemi Status trigger changes become teal decimal marks after a
  background scan. The list names their source, a checkbox hides them, and the saved picture says when the scan is
  unfinished or limited.
- A spectrogram of any channel across the whole recording, on a log frequency axis, shown relative to each
  frequency's median so changes over the night stand out.
- Compares two marked stretches in one recording. For each chosen channel the Power tab gives delta, theta,
  alpha and beta power in A and B, each band's share of the measured 0.5 to 30 Hz range, and B/A in dB, absent
  when either side has no power. Only usable EEG and EOG voltage channels are offered; the panel says when none
  can be used and says `Choose a channel.` when choices exist but none is chosen. Marks stay in the time bar. Too-short stretches, gaps, either-end filter settling, flat pieces
  and clipping are named rather than given invented numbers.
- Opens a recording cut short (a crash, a full disk) as its complete records when asked.
- Counts the network requests that the page and the worker reading the file make after a file opens, and shows the
  number. WebSockets are not in that count. The browser's own network panel shows everything.

Two open recordings are bundled (see [DATA.md](DATA.md)): a 6.8 hour Sleep-EDF night with its technician-scored
hypnogram, and a 64-channel motor imagery run from PhysioNet.

## Use it

Open [aariv.xyz/leadline](https://aariv.xyz/leadline/) and pick **Samples**, or run it yourself with Node.js 22.12 or a later 22 release, 24, or 26 and newer:

```sh
git clone https://github.com/draarivpatel-ui/leadline.git
cd leadline
npm install
npm run dev        # http://localhost:5173
npm run build      # static site in dist/, works from any sub-path
```

Open a file with **Open** or drop it on the page. To add a hypnogram, select the recording and its
`*-Hypnogram.edf` together.

**Save picture** writes a PNG of the open view at twice the screen size: the traces with their scales and clock
axis, the hypnogram, the spectrogram and the display settings. Its facts also name every adjusted row by row number,
name and resulting scale, so a live cursor value cannot hide that scale. Settled fixed scale wording says nominal or measured at
capture, because printing or resizing the PNG changes its physical size. The file name and the patient fields stay out of it.
The marks you see are in it, so read them before you share the picture.

Keyboard: left and right arrows page by one window (Shift for a fifth), Home and End.
Focus the traces before using `+` and `-` for gain. The channel list is one tab stop: Arrow Up and Arrow Down move
between rows and keep the focused row in view, `+` and `-` change the focused row, and `B` marks it bad or clears
the mark; those editing keys first bring the row back into view. `Escape` hides the row buttons; Up, Down, a scale key, `B` or entering a row with the pointer shows them again. A mouse can drag a row
label up or down to make that row smaller or larger. In the channel list and trace field, Ctrl, Cmd and Alt key combinations stay with the browser. With
a finger the label scrolls normally, a tap shows the row buttons, and the buttons travel with their row.
The depth profile is a slider: click or drag it, or focus it and use the arrow keys.

## How it works

```
File (Blob) --slice--> Web Worker ----------------------------> page
                       src/core/edf      header, TALs, record times, Blob-slice reads with a block cache
                       src/core/montage  derivations from electrode labels
                       src/core/dsp      Butterworth and notch (zero phase), min/max decimation, FFT, PSD
                       src/core/engine   readWindow, spectrogram, band power, hypnogram, annotations
                                                                  src/app  canvas traces, depth profile,
                                                                           spectrogram, controls
```

- **Reading.** Only the byte ranges a window needs are read for signals (`Blob.slice`), so a large file never sits in memory.
  Opening an EDF+ or BDF+ file finds the annotations of every record; in records with 256 kB or more of
  samples, the samples are skipped. In a BioSemi BDF the triggers are read in the background after that, over the whole
  file, which also skips the other channels only when a record holds 256 kB or more of them. At most 100,000 trigger
  marks are kept, and the panel says when more exist.
  Physical values use EDFlib's arithmetic order and match pyEDFlib bit for bit.
- **Windowed filtering.** The viewer reads and discards up to 120 seconds on each side of the window.
  It uses the filter's pole radii to estimate when the response falls to 1e-6. Filters run on
  each gap-free stretch of an EDF+D file separately.
- **The engine API** (`src/core/index.ts`) is plain async methods on transferable data. It runs as is in Node
  (the tests use it there) or in a Worker through `createEngineClient`.

The full specification, with the primary sources and how other readers behave, is in [SPEC.md](SPEC.md).

## Tested against

| What | Against | Result |
| --- | --- | --- |
| Digital and physical samples, 11 files (EDF, EDF+, BDF, BDF+) | pyEDFlib 0.1.42 | SHA-256 of every signal's full arrays identical |
| Physical samples | MNE-Python 1.8.0 | within 1e-9 relative |
| Discontinuous EDF+D and BDF+D (pyEDFlib refuses them) | independent Python writer and edfcore 0.6 | record times, segments, annotations and samples equal |
| BioSemi Status trigger times and values, synthetic and real BDF | MNE-Python 1.8.0 and pyEDFlib 0.1.42 | times and values agree in continuous files tested without drift. Leadline keeps the BDF+D pauses that MNE drops |
| 12 malformed or truncated files | expected error codes | each fails cleanly or opens with a warning |
| Butterworth, notch, filter chain, spectrogram | SciPy 1.13.1 | within 1e-9 relative |
| Welch band power on made-up sines, noise, drift, a step, clipping and several sample rates | SciPy 1.13.1 `welch` and MNE-Python 1.8.0 `psd_array_welch` | SciPy and MNE agree exactly; Leadline within 5.5e-12 absolute and 4.6e-13 relative |
| The engine in Chrome through a Vite harness | 10 checks | includes zero requests to any other origin |
| The built app in headless Chrome | more than 80 checks | includes zero requests to any other origin |

```sh
sh scripts/fetch-test-data.sh                  # PhysioNet and third-party test files, SHA-256 pinned
python3 -m venv .scratch/venv && .scratch/venv/bin/pip install -r scripts/golden/requirements.txt
sh scripts/golden/run.sh                       # reference values from pyEDFlib, MNE and SciPy
npx vitest run                                 # all unit tests
node tests/browser/run-harness.mjs             # 10 checks in Chrome
npm run build && node tests/browser/app-e2e.mjs   # more than 80 checks on the built app
node tests/browser/clinical-e2e.mjs               # pixel measurements of fixed sensitivity and paper speed
```

The reference tools need Python 3.9 to 3.12: the pinned NumPy has no ready builds for newer versions.
Without the downloaded files, `LEADLINE_ALLOW_MISSING_DATA=1 npx vitest run` runs the tests that need none of them.
The last three commands need Google Chrome installed. The built-app check includes performance checks that a slow machine can fail.

Measured on an Apple silicon Mac: a 30 s window of 64 channels with all three filters takes about 13 ms in the
engine and about 26 to 33 ms from request to drawn frame in Chrome.

## Limits

- Reads only; it does not write or edit EDF files.
- Channel types are read from labels, units and rates (EDF+ standard texts). A non-EEG channel with an EEG-like
  label, unit and rate is filtered as EEG.
- The BioSemi Status channel is decoded only when its layout is certainly BioSemi; otherwise it remains drawn as
  a number and no trigger claim is made.
- Annotations are recognised only in EDF+ and BDF+ files, as the standard defines them.
- In EDF+ and BDF+ files, a record start that is early or late by no more than half a sample of the fastest
  channel does not count as a gap. The samples stay together at the rate in the header, and marks and sleep
  stages move with them. The list of marks shows the written times and durations. Small shifts can add up.
  Once the difference exceeds half a sample, the file notes and saved picture say how far the clock on the
  page can differ from the file. When the sample clock is ahead, a pause shorter than that shift keeps its
  written length. After a pause at least that long the next run starts at its written time, and the correction
  changes gradually across the pause so marks never run backwards. A backward shift is carried instead. A record
  that starts more than half a sample early is refused. See
  [Time grid and gaps](SPEC.md#time-grid-and-gaps) for the 1e-7 s tolerance at very high sample rates.
- The spectrogram is a Hann-window periodogram averaged into columns; there is no multitaper option.
- Screen millimetres are nominal CSS millimetres unless measured with a ruler. Browser zoom and another monitor can
  change the real size; measure again after zooming or moving to another screen. A measurement is keyed to its device
  pixel ratio. This is display scaling, not clinical measurement accuracy.

## Disclaimer

Leadline is for research and learning. **It is not a medical device and not for diagnosis.** Do not use it to make
clinical decisions.

## Licence

MIT, see [LICENSE](LICENSE). The Sounding typeface is under the SIL Open Font License 1.1 (`fonts/OFL.txt`).

## Credits

Third-party pieces are listed in [THIRD_PARTY.md](THIRD_PARTY.md):

- The interface typeface, Sounding (`fonts/`, OFL 1.1), is a modified version of Barlow Semi Condensed by the
  Barlow Project Authors.
- Bundled recordings: PhysioNet Sleep-EDF Expanded (Kemp et al.) and EEG Motor Movement/Imagery (Schalk), both
  ODC-By 1.0, with attribution in [DATA.md](DATA.md).
- The EDF and EDF+ specifications by Bob Kemp and colleagues (edfplus.info), the BioSemi BDF description and the
  BDF+ description by Teunis van Beelen.
