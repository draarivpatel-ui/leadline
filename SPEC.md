# Leadline engine specification

What the engine reads, how it computes what the viewer draws, and which source each rule comes from. Every
source below was opened and read on 2026-11-16 except where another date is named.

## 1. Sources

| Source | What it settles |
| --- | --- |
| EDF spec, https://www.edfplus.info/specs/edf.html (Kemp et al. 1992, Electroenceph. Clin. Neurophysiol. 82:391-393) | Header layout, 16-bit little-endian two's complement samples, digital to physical scaling by the four extremes |
| EDF+ spec, https://www.edfplus.info/specs/edfplus.html (Kemp and Olivan 2003, Clin. Neurophysiol. 114:1755-1761) | `EDF+C` / `EDF+D`, the 12 additional specs, the `EDF Annotations` signal, TAL syntax, record time-keeping, 1985 clipping year |
| EDF+ standard texts, https://www.edfplus.info/specs/edftexts.html | Electrode names (10-20, and 10-10 aliases T7/T8/P7/P8 = T3/T4/T5/T6), sleep stage texts, `@@` channel links |
| EDF FAQ and downloads, https://www.edfplus.info/specs/edffaq.html, /downloads/index.html | Calibration and example files (edfcalib.zip) |
| BioSemi BDF, https://www.biosemi.com/faq/file_format.htm | BDF version bytes 0xFF + `BIOSEMI`, `24BIT` reserved field, 24-bit little endian samples, Status channel last |
| BioSemi trigger signals, https://www.biosemi.com/faq/trigger_signals.htm (opened 2026-12-30) | Status channel bits 0 to 15 are trigger inputs 1 to 16; bit 16 is a new epoch, bit 17 speed bit 0, bit 18 speed bit 1, bit 19 speed bit 2, bit 20 CMS in range, bit 21 speed bit 3, bit 22 battery low, bit 23 ActiveTwo Mk2 |
| BioSemi headcaps, https://www.biosemi.com/headcap.htm (opened 2026-12-24) | ABC-labelled caps and electrode sets use A1 to A32, B1 to B32 and further lettered banks; the 10/20 and ABC layouts only partly overlap |
| BDF+ description, https://www.teuniz.net/edfbrowser/bdfplus%20format%20description.html | `BDF+C` / `BDF+D`, `BDF Annotations` label, annotation digital range -8388608..8388607 (the edfplus.info BDF+ page returns 404) |
| pyEDFlib 0.1.42 (BSD-3-Clause), wraps EDFlib (C) | Reference reader for tests: physical = bitValue * (offset + digital), offset = pmax / bitValue - dmax |
| MNE-Python 1.8.0 (BSD-3-Clause), `mne/io/edf/edf.py` | Second reference. Reads TALs with a regex, converts to volts, resamples lower-rate channels to the highest rate |
| SciPy 1.13.1 documentation and behaviour (`butter`, `iirnotch`, `sosfiltfilt`, `filtfilt`, `sosfilt_zi`, `spectrogram`, `welch`) | The exact filter and spectral definitions the engine reproduces |
| edfcore 0.6.325 (MIT), https://github.com/tayal-sarthak/edfcore | Independent TypeScript reader used only as a test oracle (dev dependency) |
| EDFbrowser (GPL-3) by Teunis van Beelen | Behaviour reference only (its test files). No code read or copied, because GPL code cannot go into an MIT repo |

### How other readers do it (prior art)

- **EDFlib / pyEDFlib**: reads EDF, EDF+, BDF, BDF+ continuous files. Refuses discontinuous files outright
  ("The file is discontinuous and cannot be read", checked on our synthetic EDF+D). Annotation onsets in 100 ns
  ticks. A missing annotation duration is returned as -1.
- **MNE-Python**: opens EDF+D but treats it as continuous (gaps are dropped, samples are concatenated), and on our
  synthetic EDF+D it returned 2 of the 6 annotations. Converts uV to V, resamples lower-rate channels by
  interpolation to the highest rate. So MNE is compared only on channels at the highest rate, with a tolerance.
  Its `find_events` defaults are not trigger-change semantics: `consecutive='increasing'` misses a direct change to
  a lower non-zero value, `initial_event=False` drops a value already on at the start, and an onset still active at
  the end is dropped as orphaned. The comparison uses `consecutive=True`, `initial_event=True`, `shortest_event=0`
  and mask `0xffff`.
- **edfcore** (MIT, TypeScript): random access through byte sources, full record index for EDF+D gaps, refuses a
  seconds-to-record mapping until the index is built. Agrees with us on every file tested (section 7).
- **Pixpipe/edfdecoder** (MIT, 2022), **somnonetz/copla-editor** (MIT, 2023), **mleprince/web-edf-viewer**
  (MIT, 2023): browser EDF readers that load the whole file into an ArrayBuffer; no BDF+D or windowed reads.
  **BilalZonjy/EDFViewer** has no licence and was not read. None of these is copied.

Leadline has its own parser because the viewer needs record-level control of Blob slices for pixel-width window
reads, and because a parser that is checked sample for sample against pyEDFlib is part of the deliverable.

## 2. File structure

Header record: 256 fixed bytes, then 256 bytes per signal, all US-ASCII padded with spaces (NUL padding is also
accepted). Fields in order and widths:

| Bytes | Field |
| --- | --- |
| 8 | version: `0` (EDF) or 0xFF `BIOSEMI` (BDF) |
| 80 | local patient identification (EDF+: code, sex, birthdate, name, extra) |
| 80 | local recording identification (EDF+: `Startdate dd-MMM-yyyy`, admin code, technician, equipment, extra) |
| 8 + 8 | start date `dd.mm.yy`, start time `hh.mm.ss` |
| 8 | header bytes, must equal 256 * (ns + 1) |
| 44 | reserved: `EDF+C`, `EDF+D`, `BDF+C`, `BDF+D`, `24BIT`, or anything for plain EDF |
| 8 | number of data records (-1 only while recording) |
| 8 | duration of a data record in seconds |
| 4 | ns, number of signals |
| ns x (16, 80, 8, 8, 8, 8, 8, 80, 8, 32) | label, transducer, physical dimension, physical min, physical max, digital min, digital max, prefiltering, samples per record, reserved |

Data records follow, each holding `samples per record` samples of signal 1, then signal 2, and so on. EDF
samples are 2 bytes, BDF samples 3 bytes, both little endian two's complement (BDF: sign-extend bit 23).

### Start date and year

EDF+ item 2: two-digit years use 1985 as the clipping year (85..99 are 1985..1999, 00..84 are 2000..2084). When
an EDF+ recording field starts with `Startdate dd-MMM-yyyy`, that date wins (item 4). Times are local
wall-clock time of the recording site with no time zone, so the engine keeps them zone-less.

A date with day or month `00` (left by tools that remove the date) counts as unknown: the file opens with a warning, and
only its time of day is shown. A time with 60 seconds is read as the next full minute, with a warning.

## 3. Digital to physical

`bitValue = (pmax - pmin) / (dmax - dmin)`, `offset = pmax / bitValue - dmax`,
`physical = bitValue * (offset + digital)`.

This is the same arithmetic order EDFlib uses. Measured on the test files: this order reproduces pyEDFlib's
float64 output bit for bit, while the algebraically equal `(d - dmin) * bitValue + pmin` differs by up to
2e-12 on BioSemi files. The display path stores float32; the `readPhysical` path returns float64.

## 4. EDF+ annotations and time

- An `EDF Annotations` (EDF+) or `BDF Annotations` (BDF+) signal carries bytes, not samples, and only its label
  and samples per record are meaningful. Annotation signals are only recognised in `+` files.
- TAL: `Onset [0x15 Duration] 0x14 text 0x14 [text 0x14 ...] 0x00`. Onset starts with `+` or `-`. Texts are
  UTF-8. Unused bytes are 0x00.
- The first annotation of the first TAL of the first annotation signal in every record is empty; its onset is
  that record's start time (section 2.2.4). Further texts in that TAL are real annotations.
- EDF+ and BDF+ record starts come from the time-keeping TALs. A `+C` file opens with a warning if there are
  pauses or if a missing time is filled in by assuming contiguous records. In a `+D` file every record must have
  a time-keeping TAL, else `NO_TIMEKEEPING`.
- Malformed TALs never throw: the TAL is skipped and a warning is added (a broken annotation should not hide the
  signals). A TAL that runs to the end of its record without 0x00 is reported the same way, and still read when its last
  byte is 0x14, because its texts are then complete. It sets no record time.
- A separate annotation file (EDF+ derived file, section 2.3, for example a Sleep-EDF hypnogram) is aligned by the
  difference of the two header start times. When neither file gives its date, only the times of day are matched: the
  file then starts at most 12 hours before or after the recording, and a note says so. When only one gives its date,
  the file is refused.

### Time grid and gaps

The 8-character duration field cannot hold every duration exactly (1/30 s is written `0.033333` or `0.033334`).
At each boundary, compare the next written start with the previous written start plus the header duration.
A difference within half a sample of the fastest signal (at least 1e-7 s) counts as contiguous, except that a
pause of a full sample always counts as a gap. Because the written decimal seconds are subtracted in floating
point, a tie within 1e-9 s of exactly half a sample still counts as a tie. Larger overlaps are `BAD_TAL`.
When the sample clock is ahead of the written clock, that shift can consume the next pause. A pause more than
half a sample shorter than the shift keeps its written length.

The first run starts at its written time. Each later run starts at the end of the preceding run plus the pause
while that pause is more than half a sample shorter than a forward clock shift before it. After a pause at least that
long, or shorter by no more than half a sample, the next run starts at its written time or the end of the preceding run,
whichever is later. The difference from the written time is never more than half a sample, so the pause is never negative
and no sample is hidden. A backward clock shift does not consume
the pause and is carried forward. Within a run, records follow one another at
the header rate. Each signal uses the sample grid of the run at the window start, even when a filter reads an
earlier margin. Only run starts are rounded to this grid, by at most half a sample of that signal. Subsequent
records advance by their exact sample count. Gap samples are NaN.

Marks and sleep stages move with the signals. After aligning any separate file, map each endpoint by its offset
from the written record start. Between the last sample of the fastest channel and the next contiguous start,
interpolate the clock correction linearly. Across a pause, interpolate it from the end of one run to the start
of the next, so marks never run backwards when the correction is taken back. The list shows the written
times and durations, while drawing and jumping use signal time. If the largest shift exceeds half a sample of
the fastest channel, the file notes and saved picture say how far the signal clock can differ from the file.
With the 30 s grid and a window of whole 30 s intervals, page turns and overview jumps snap to multiples of 30 s of signal time.
A full forward page uses the latest multiple that does not start after the end of the window on screen, and a full
backward page uses the earliest multiple that does not end before its start. The result is still clamped to the file.
When the file clock drifts, a sleep stage can begin a little inside a page.

### BioSemi Status triggers

BioSemi's file format page says that the last channel of a BDF file is always the trigger Status channel. Its
trigger page says that bits 0 to 15 are the sixteen trigger inputs, high for on. The high bits are amplifier state,
not trigger values: bit 16 new epoch, bit 17 speed bit 0, bit 18 speed bit 1, bit 19 speed bit 2, bit 20 CMS in
range, bit 21 speed bit 3, bit 22 battery low, and bit 23 ActiveTwo Mk2. They are masked away and are not displayed as events.

Recognition is deliberately narrow because decoding changes the meaning of a signal. Leadline decodes only a
24-bit BDF whose plain reserved field is `24BIT` (a `BDF+C` or `BDF+D` field already proves the plus variant), whose
last signal is exactly `Status` and can be drawn, whose digital range is the full signed 24-bit range -8388608 to
8388607, and whose sample rate is positive. Annotation signals and unused inputs with equal limits do not count in the
position and uniqueness tests; a signal left out for its rate does. Any other spelling, position, range or format
leaves the channel as a plain signal; nothing is decoded and nothing is claimed.

The decoder reads the Status bytes in file order, independent of physical scaling, and compares only the low 16
bits. A mark is made at the first sample whose non-zero low-bit value differs from the previous recorded sample.
That includes one-sample values and direct changes from one non-zero value to another. A return to zero ends the old
value but is not itself a mark.

The time is `run start + sample index within the run / Status sample rate` on the signal clock. The trigger
already has the time of the first sample with that value and needs no further clock correction. BioSemi states that the
Status channel is sampled together with the electrode channels, so a native file normally has the same rate. A
converted file can have another rate, and its own rate is still the only defensible grid.

A non-zero value already present in the first sample is listed at time 0 with the words `already on`, because the
recording cannot prove when it began. In a discontinuous file, samples in a gap do not exist and triggers wholly
inside a gap are unknowable. The last recorded sample before the gap is compared with the first recorded sample
after it. If the value is new and non-zero, the first sample after the gap is listed with the words `after a gap`;
if it is unchanged, no new mark is made. Neither form claims the true onset inside the unknown interval.

These marks enter the normal annotation list as `Trigger <decimal value>`, with source `BioSemi Status channel` and
a numeric `trigger` field in the engine API. They are point marks because the requested output is the time of each
change, not a guessed duration. Opening never waits for the scan. The scan reads the file in chunks (the other
channels are skipped only when a record holds 256 kB or more of them), keeps only the changes, and yields after short steps so window and filter requests are answered while it runs. The samples
of a long recording never sit in memory. A newer scan, closing the recording, or a file that successfully replaces it
aborts the older scan; a failed attempt to open another file does not. A scan read error leaves the recording open
and the annotations panel says that the triggers could not be read.

At most 100,000 trigger marks are kept. If another change exists after them, the scan stops there, the panel says
that the first 100,000 are shown and that more are in the file, and a saved picture says the same when they are
visible. There is never a silent cut. While the scan is under way, a saved picture says that the triggers are still
being read; after a read error it says that they could not be read. The engine keeps the exact computed onset; the
list's clock text is rounded to the nearest microsecond so millisecond and faster triggers do not share one
whole-second label.

## 5. Validation and errors

`EdfError.code` is stable:

| Code | When |
| --- | --- |
| `TOO_SHORT` | under 256 bytes, or the file ends inside its header |
| `BAD_VERSION` | version is neither `0` nor 0xFF `BIOSEMI` |
| `BAD_FIELD` | a number field is not a number (decimal comma, letters), date or time not parseable or out of range, record count below -1 |
| `HEADER_SIZE_MISMATCH` | header bytes field differs from 256 * (ns + 1) |
| `NO_SIGNALS` | ns below 1 or a data record with no samples. `Engine.open` also returns this error if the file has no complete data records or contains neither signals nor annotations. |
| `ANNOTATIONS_ONLY` | With `requireSignals` set, the header has only annotation signals. The viewer checks the annotation data separately when adding it to a recording. |
| `BAD_SIGNAL` | an ordinary signal with no samples per record, or no signal left with a scale (see the warnings) |
| `BAD_RECORD_DURATION` | duration 0 or negative while the file has ordinary signals (EDF+ 2.1.2 allows 0 for annotation-only files, and for EDF+D files with one sample per record and signal, of which only the annotations are read) |
| `TRUNCATED` | fewer complete records than the header promises (open with `allowTruncated` to read the complete ones) |
| `NO_TIMEKEEPING` | an EDF+D/BDF+D file with no annotation signal, or with records without time-keeping (`+C` files open with a warning, unless a signal carries a similar label such as `EDF Annotations` in a BDF+ file) |
| `BAD_TAL` | records that go back in time |
| `UNREADABLE` | the browser cannot read the chosen file, gets fewer bytes than asked for, or finds another start (first 128 KB, without the record count) than when it was opened |

In EDF+ and BDF+ files a signal whose written sample count and decimal record duration give strictly more
than 2 million samples a second is left out with a warning; exactly 2 million opens. If no ordinary signal
and no annotation signal is left, the file is not opened.

Warnings (opens, but says so): record count -1 (count taken from the file size), bytes after the last record,
digital range wider than the sample width, digital max below digital min (a negative gain, unless the physical limits are reversed too), signals whose digital or physical limits are equal (they have no scale and
are left out, as in the unused `-` channels of CHB-MIT), EDF+ recording field without `Startdate`, malformed TALs.

## 6. Signal processing

All filters are zero phase (forward and backward), because a viewer must not shift spikes in time.

| Filter | Definition (SciPy equivalent) |
| --- | --- |
| High-pass | `sosfiltfilt(butter(order, fc, 'highpass', fs=fs, output='sos'), x)` |
| Low-pass | `sosfiltfilt(butter(order, fc, 'lowpass', fs=fs, output='sos'), x)` |
| Notch 50/60 Hz | `filtfilt(*iirnotch(f0, Q, fs=fs), x)`, Q = 30 by default |
| Chain | high-pass, then low-pass, then notch, each as above. Default order 2 (4 after the zero-phase doubling) |

Which channels are filtered. The display filters are for EEG, so each derivation has a kind
(`src/core/montage.ts`, `channelKind`), and the chain is chosen by rate and kind:
- `other`, drawn exactly as recorded: a unit that is not a voltage (degC, %, bpm, Boolean, empty; the test is
  `/v$|volts?$|^(micro|milli)vol$/i`, so uV, uv, UV, µV and volt words such as uVolt are voltages, also microvolt
  and millivolt, of which the eight characters of the header field keep `microvol` and `millivol`),
  a rate below 32 Hz, or a label that starts with a non-EEG EDF+ standard-text type or common PSG name as a whole
  word (ECG, EKG, EMG, Resp, Temp, Event, SaO2, SpO2, Pleth, Status and others), after a leading `EEG ` is
  stripped (TUH `EEG EKG1-REF` is `other`). `skippedFilters` then holds
  `all filters (not an EEG channel)`. Filtering uses this voltage, rate and label rule. Fixed sensitivity uses its
  own wider heart exception and also requires a convertible voltage unit.
- `eog` (labels starting EOG, LOC or ROC, or the AASM `E1` or `E2` on an M1, M2, A1 or A2 reference, such as
  `E1-M2`; bare `E1` stays EEG): the same chain, but a high-pass above 0.3 Hz is lowered to 0.3 Hz, the
  AASM EOG setting, so slow eye movements survive; `skippedFilters` says so (`high-pass 1 Hz (EOG keeps 0.3 Hz)`).
- `eeg`: everything else at an EEG rate, including bare electrode names (`Fc5.`, BioSemi `A1`, EGI `E1`). Bipolar
  and average derivations are EEG by construction.
The page tags a row `raw` when it got none of the chosen filters and `part` when it missed some, lists them in the
row's title, and after a filter or montage change says in one line which filters were not applied.
Defaults on the page: a sleep recording opens at 0.3 to 35 Hz, other EEG at
1 to 70 Hz (a zero-phase order 2 high-pass at 1 Hz draws a 0.5 Hz wave at 6% of its amplitude, which hides N3
slow waves). A recording is sleep (`isSleepRecording`) when it has scored stages, or an EOG row together with a
signal only a sleep study records (chin, submental or leg EMG, airflow, oximetry, breathing effort, snoring). An
eye channel alone is not enough: routine clinical EEG often carries EOG, LOC or ROC, and bare `EMG` and `Resp` rows
too (TUH `EMG-REF`, `EEG RESP1-REF`), so none of those counts. Kinds come from label, unit and rate as above; this rule looks only at the kinds and the labels.
Once the user picks a filter, later files keep it.

Each request takes the montage and filter chains once, before its first read, so a settings change while a window
or a whole-night spectrogram is being read never mixes two settings.

Design: Butterworth analog prototype poles `-exp(j*pi*m/(2N))`, prewarped cutoff `4*tan(pi*Wn/2)`, bilinear
transform with fs = 2, poles paired into biquads, unit passband gain. Zero-phase: odd extension of
`3 * (2 * sections + 1 - trailing zero sections)` samples on each side (SciPy's default `padlen`), initial
state `sosfilt_zi * first sample` for each pass. A filter whose cutoff is at or above a channel's Nyquist frequency
is skipped for that channel and reported in `skippedFilters`.

Windowed filtering. Filtering only the visible 30 s would differ from filtering the whole recording near the window
edges. The engine reads a margin on each side equal to the number of samples after which the slowest pole of the
chain has decayed to 1e-6 (`settleSamples`, from the pole radii), capped at 120 s, then discards it. Tested: the
windowed result equals SciPy on the whole signal to 1e-4 of the signal peak. Filters run on each gap-free run
separately, so nothing is smeared across an EDF+D gap.

Montages:
- As recorded: every ordinary signal.
- Bipolar double banana: Fp1-F7, F7-T3, T3-T5, T5-O1, Fp2-F8, F8-T4, T4-T6, T6-O2, Fp1-F3, F3-C3, C3-P3, P3-O1,
  Fp2-F4, F4-C4, C4-P4, P4-O2, Fz-Cz, Cz-Pz. A pair is built only if both electrodes exist with the same rate and
  unit. Labels are read leniently (`EEG Fp1-REF`, `Fp1-LE`, `C3-A2`, `Fc5.`; spaces around the separator and case
  do not matter). Bipolar labels such as `Fpz-Cz` are not single electrodes and are left out.
- BioSemi ABC cable labels: cap recognition uses the same normalization, including reference suffixes. Only `E1`
  and `E2` on an ear or mastoid reference, forms such as `E1-M2`, are kept out because they are common eye-channel
  labels. The evidence labels are `A3` to `A32`, `C7` and up, any `B`, `D`, `E`, `G` or `H` followed by a number,
  and an `F` followed by a number that is not a true 10-10 position (`F11` and up; `F1` and its neighbours are
  positions). Five different EEG-like evidence labels are required, or four from `C7` up, as in a file with `C1` to `C10`. Some
  caps with electrode names have a `C7` and a `C8`, so two are not enough. Four of any kind could be the
  ordinary sleep auxiliary labels `B1`, `D1`, `E1` and `E2`, while even half a lettered cap has dozens. When the
  count is met, every `A` to `H` letter followed by a number is treated as a cable name, including `A1`, `A2`, `C1`
  to `C6` and the lower `F` labels. These cap files then get no bipolar or average montage. A file containing
  nothing but `C1` to `C6` cannot be told from a true 10-10 file, so those names keep their positional meaning
  there. Lettered 64-channel files such as `A1` to `B32` receive no average reference; Leadline does not map their
  labels to positions.
- Average reference: each scalp electrode minus the mean of the largest group of scalp electrodes sharing a rate,
  unit and reference (ear and mastoid electrodes excluded); needs at least 3. Signals marked bad are left out of
  that mean while their rows stay drawn against the mean of the good signals. When one good signal is left it is the
  whole mean. When every signal in the average is bad, no average is applied and the traces are the recorded signals;
  the File panel and saved facts say so. Average rows are named with `-Avg`, which is removed in that all-bad recorded
  form unless the recorded name itself ends in `-AVG`.
- References: the reference a label names (`C3-A2` is A2, `Fp1-REF` and a bare `Fz` are the common reference) is
  kept. A bipolar pair is built only when both electrodes share it. When a file mixes references, the montage note
  says so and names what was left out (shown on the File tab, in the montage option's title and when chosen).

Drawing: min/max decimation. Each pixel column keeps the lowest and highest sample of its time span, so a
one-sample spike stays visible at any zoom. When a window has at most 2 samples per column, raw samples are
returned instead.
Unless a sample lies exactly on an edge, a window also gets the sample before its start and the one after its end, so the line of a 1 Hz row reaches both edges.
A sample with a gap on both sides is drawn as a dot.

Display scale. By default rows are autoscaled in their own stored unit and the free gain control multiplies that
fit. A fixed sensitivity instead uses the ratio k = (px/mm * microvolts per channel unit) / sensitivity pixels per
channel unit before gain, so row height cancels and uV, mV, V and their recognised words draw at the same physical
scale. Rows with ECG or EKG as a word anywhere, numbered heart leads at the start (after one leading EEG prefix),
and rows with empty, unknown or non-voltage units receive no µV/mm scaling and keep automatic fitting. In
sensitivity mode the readout and figure facts count these fitted rows. A sensitivity choice is exact at gain 1; if
the user then changes gain, the interface and figure facts name sensitivity divided by gain. Fixed paper speed sets
window seconds = trace width / (px/mm * mm/s), so resizing changes the time shown rather than the speed. While a
replacement is read, the page and picture omit speed rather than attribute it to a stretched old window. Screen
millimetres are the CSS nominal 96/25.4 px until a ruler measurement in the same device-pixel-ratio context replaces
them. They are display geometry, not a clinical accuracy claim. The saved PNG is scaled image data; settled facts say
nominal or measured at capture, which remains true after print scaling.

Per-channel display scale. A row can carry one extra view-only multiplier. It is applied after the shared automatic
or fixed sensitivity scale, changes only the pixels of that row and never changes the stored samples, the time grid,
filters, paging or the measured scale. The row label shows the resulting scale bar value when it fits and the cursor is away; the exported picture always names it. Mouse
drag and keyboard steps use the same factor of 1.5 as the shared gain control. A vertical mouse drag of the row label,
after a 7 px dead zone so a click wobble stays a click, is a continuous form of the same multiplier clamped from 1/16
to 64. With a finger the row label keeps normal scrolling and never drag-scales; a tap shows the smaller, larger and
bad buttons. Reset row scales is in the File panel, where opening it never changes the top bar or trace height; it
removes every per-row multiplier at once while the shared gain still applies. Reset, choosing a replacement file
and choosing a montage each end a mouse drag or waiting touch tap immediately. Scale changes are announced in a polite
live region, and choosing a replacement file or montage drops a waiting announcement and empties that region. Because
the page otherwise keeps no view state after a reload, these multipliers are session-only and are not written to storage or uploaded. The saved
picture keeps its count of adjusted rows and adds a facts entry naming every adjusted row by row number, channel name
and resulting scale-bar value, because a live cursor value can replace the scale in a short row. A long
list of bad rows shows its first three and then counts the rest rather than cutting them silently. In a crowded short
row the channel name and scale bar are kept first; the tag disappears before the value, and the value before the
name. The exported picture uses the same laid-out row. If the row that prints a shared scale hides it, the next row
in that run prints it instead; if no row in the run can print it, the facts line names that scale once. A changed
row keeps its own number visible when it fits, and a long channel name may shorten with an ellipsis for that number;
a short channel name never does.

Channel visibility. A Channels button beside Save picture opens a dialog listing every row of the
current montage in order with a checkbox, a row number and the channel name. Where the full button would add a line
it becomes a compact rows button. While rows are hidden that compact button shows a count such as `11/64`; its
accessible name and title always use the full words. The spectrogram choice never gives up width for the button.
If even the compact button would add a line or narrow that choice, it sits beside Montage in
the display settings instead. When neither bottom form fits and the settings place would cost more height, the cheaper
bottom form stays and that bar grows. This happens at some widths while the display settings are open, and with large
browser text. At 100 percent text with the settings closed the button added no height at any width measured from 320
to 1440 px. While the settings are closed and rows are hidden there,
the settings button carries the short count without growing, and its accessible name says how many rows are shown.
Once placed, hiding or showing rows does not change the height of either bar or the trace field. The list is made whole and scrolls. A
filter narrows the list by the printed row number or name without changing the drawing; All and None act on the
listed rows only, and with no filter that is every row. While a filter is typed the buttons say how many listed rows
they will show or hide. The filter is empty every time the dialog opens. The count is shown as `12 of 64 shown`
(with the real counts). In the compact button only the short form `11/64` is visible. When every row is hidden
the trace field and the saved picture say `0 of 64 channels are shown. Choose Channels to show rows.` (with the real
total, or `channel is` for one).

Hidden rows are view membership only. They are not removed from the recording, montage, window result, average
reference, filters, spectrogram, Power channel picker, annotations, bad marks, shared or per-row scales, offsets or
file facts. Hiding and showing never asks the worker for a new window and never recomputes a measured scale. The
trace scene receives the visible window rows in their original order, so labels and pixels still describe the same
derivation. When few enough rows are left, each one gets more height, divided in the same way a file with fewer signals does. Group rules,
scale bars and exported labels are calculated between visible neighbours. A cursor value belongs to its own row.
Notes and counts about fitted, adjusted, bad or unfiltered rows count only the rows that are drawn.

The choice belongs to the montage where it was made. A montage not touched shows every row; returning to a touched
montage restores that montage's own set. Opening another file forgets every set and shows every row. The page says
the count whenever one or more rows are hidden, and the saved picture carries the same fact. A visibility choice is
remembered by its derivation and montage row number, so duplicate names remain distinct. A bad mark, a row's own
scale and the keyboard row stay with their signal when rows above are hidden or shown. When hiding or showing rows,
the first visible signal that remains shown keeps its place at the top of the trace scroll; if it was hidden, the
next shown signal below it takes that place, and a view already at the end stays at the end.

Large browser text. The gain stepper and sensitivity choice use the same enlarged control height. On laptop widths
they share one line when the containing control row has room; below those widths the pair may wrap. Whole controls wrap before the pair does, which keeps the top bar lower and leaves the traces more room.

The channel label column is one tab stop with a roving tabindex. Arrow Up and Arrow Down move the focused row, plus
and minus change that row's scale, and B marks it bad or clears the mark. A scale or bad-mark key first moves the
trace scroll position only enough to bring its focused row fully back into view, so an off-screen row is never edited
unseen. In the channel list and trace field, a key pressed with Ctrl, Cmd or Alt is left to the browser, so page zoom
and browser shortcuts still work there; this sentence does not describe the depth slider or other controls with their
own key handling. After a scale or bad-mark action, focus stays on the same row. When focus moves by keyboard, or the
list receives focus by Tab, the trace scroll position moves only enough for the focused row to be fully visible. A
mouse click on a label does not move that scroll position. Re-rendering the rows does not move the scroll position back
to the focused row.

The row buttons follow their row while the list scrolls and stay inside the trace field, never over the top bar or the
strip below. Escape hides them without moving focus and stops that key event there; Up, Down, a scale key, B or
entering a row with the pointer shows them again. Turning to another page also hides them. When a row was focused only by a mouse click, the
buttons also hide after the pointer leaves. When focus came by keyboard or touch, they remain while that row keeps
focus even if the pointer leaves. The trace and label scroll positions are synchronized in both directions. Each side
keeps only its newest unconsumed synchronization write; the next scroll event always takes that pending value away,
ignores it only when the position is exactly the write, and otherwise treats the position as real input. There is no
time window in which a reverse wheel movement can be mistaken for an old echo.

Bad channels. A row can be marked bad without moving or removing it. The word `bad` stays in its label while it fits; in a crowded short row it gives way to the name and value, and the quieter trace still marks the row. Its trace is
drawn at 42 percent opacity (a change in strength, not colour alone) and the row's accessible name says that it is
bad. The mark is session-only for the open file. A mark made on a single-electrode row whose label names an electrode
belongs to that electrode: in every montage, a row is bad when its own derivation mark is set or when its plus or
minus signal is a marked electrode. A mark on a signal without an electrode identifier belongs only to that numbered
signal. Electrode identity is used only for EEG-like voltage-rate signals, so a non-EEG probe that happens to share
an electrode name remains its own signal. A bipolar pair can also be marked as a pair. Every row bad through a shared
electrode says which electrode it is bad through. When a row is bad through an electrode, its bad button says `Clear
the bad mark from electrode` followed by that electrode's name, and clearing removes the electrode mark; the clear is
spoken in the live region and shown as a toast. A channel without an electrode identifier instead says only `Marked
bad` in its tooltip and clears by its signal name, with the signal number added when the same free-form label appears
more than once. A bipolar pair marked as a pair clears by the pair name. If the row has more than one reason, one
clear action removes every reason on that row. Row counts in panels count the displayed rows that are bad for either reason. Exported facts count them and name
the rows after the count, for example `Bad channels 1 marked: #3 Fp1-F7`. The spectrogram picker and exported fact name a bad selected
spectrogram channel. Power comparisons leave bad EEG and EOG rows out of the channel picker, and the Power panel says
so; when a selected Power channel becomes bad it is not replaced by an automatic selection, and clearing one channel
after every usable channel was bad leaves the picker empty until the user chooses it.
In an average-reference montage, a bad mark changes the mean behind the reference. The row is not removed and
its position, scroll position and page do not move. Power, the spectrogram, the traces and the saved picture use the same
reference. In automatic fitting, rows are measured again after a change to the average reference, exactly as after a filter change; fixed sensitivities, each row's own plus or minus gain and the scroll position stay, and a mark in a view without an average changes no scale. The File panel says that bad channels are left out, and says when one
good channel or none is left. Exported facts also say how many good channels remain and name the bad rows left out,
whether those rows are shown or hidden. Adding annotations to the open recording, or trying a file that does not
replace it, does not cancel the reference update; only a recording that opens in its place does.

Spectrogram: `scipy.signal.spectrogram(x, fs, window='hann', nperseg, noverlap, nfft, detrend='constant',
scaling='density', mode='psd')`: periodic Hann window, segment mean removed, one-sided PSD in unit^2/Hz, returned
as 10*log10. `nfft` is the next power of two at or above `nperseg` (radix-2 FFT). Long ranges are computed in
chunks of about 10 minutes, keeping only the bins up to `fmax`, and can be averaged (in linear power) down to a
column count. Segments that touch a gap are NaN. Where 256 KB or more lie between the samples of its signals, they are
not read. The work is done in short steps, and windows are answered between them. The worker makes one
spectrogram at a time: a newer one, or another file, stops the one before.

Band power: two stretches, typed in seconds (other text, such as 1:02:03, is refused and never read as another
number), are compared with Welch's method on the same density machinery as the
spectrogram, not a second transform. The default segment is 4 s with 50 percent overlap, a periodic Hann window
and segment-mean removal. Linear power spectral densities are averaged, never their dB values. Delta, theta,
alpha and beta are 0.5 to 4, 4 to 8, 8 to 13 and 13 to 30 Hz. Power is integrated by the rectangular rule over
bin centres with lower band edges included, so unequal lengths are compared as mean power, never time sums. Relative power is
the share of the measurable 0.5 to 30 Hz total. If Nyquist cuts a band or no complete segment is usable, that
number is absent, not partly invented. Long stretches are read in overlapping chunks only to complete Welch
segments. Gap-touching Welch segments count at gaps. Settling-touching segments at either end of a filtered
gap-free run share one filter-settling count; one touching both counts once, at the gap. Forward gaps split those
runs; backward onset overlaps do not, matching the filter. Gap and settling seconds, exact unchanged runs of at
least about a second, and samples at a digital limit are disclosed. When the 120 s margin cap can cut settling,
the quality line says so. The picker is limited to usable EEG and EOG voltage channels; a picker with no usable inputs says
"This file has no EEG or EOG channel this comparison can use." The montage and display filters apply to both
stretches and are named. Rows marked bad are not offered in the picker, and the panel says how many are left out.
Filters still run on each gap-free run separately. B/A is 10*log10 power ratio in dB,
absent when either side has no power, with no significance or diagnostic claim. When no usable segment of a stretch
changes at all in the recording, its power is 0 also after filtering, and share and B/A are absent. The worker runs one comparison
at a time; a newer comparison or another file stops the one before.

Hypnogram: from annotations whose text is `Sleep stage W/1/2/3/4/R/?/M/N/N1/N2/N3` or `Movement time` (`M` is movement time, too). R&K stage 4
is kept as its own stage (N4) rather than merged into N3, so nothing is reinterpreted. A stage without a duration
lasts until the next stage annotation, and the last one lasts 30 s.

## 7. Verification

The README (Tested against) has the exact commands and counts. Summary:
- 11 real or third-party files (Sleep-EDF PSG and hypnogram, EEG Motor Movement/Imagery, teuniz EDF+ and BDF+
  generators, the old EDF generator, two BioSemi BDF files, the edfplus.info PositiveSpikes file) plus one
  synthetic EDF+C: SHA-256 of every signal's full digital (int32) and physical (float64) array equals pyEDFlib's.
  Annotation onsets within 1e-7 s, durations and texts identical.
- MNE-Python: physical values times the unit scale agree to 1e-9 relative on all highest-rate channels (BioSemi
  Status excluded).
- BioSemi Status triggers: synthetic continuous, mixed-rate and discontinuous files and one small real BDF are
  compared with MNE `find_events` and pyEDFlib native samples. The test files have no clock drift. Continuous-file
  times and values agree. MNE concatenates the discontinuous file, so its post-gap time is early. Leadline keeps
  the measured pause.
  The asynchronous scan is measured on a synthetic 500 MB BDF: time to the first picture is compared with the
  synchronous scan and with a build without trigger decoding, and paging and a filter change are measured while
  the scan is under way.
- EDF+D and BDF+D: pyEDFlib refuses them, so the truth is the independent Python writer
  (`scripts/golden/make_synthetic.py`) plus edfcore's record index: record onsets, segments, annotations (including
  a negative onset and UTF-8 text) and digital values all agree.
- 12 malformed files: each fails with its expected code or opens with a warning; none hangs.
- Filters and spectrogram: equal to SciPy to 1e-9 relative on real EEG (5 Butterworth designs including odd
  orders, two notches, the full chain, three spectrogram settings).
- Band power: made-up sine, noise, drift, step, flat, clipped and mixed-rate signals are compared with SciPy
  `welch` and MNE `psd_array_welch` using the same window, overlap, detrending and mean averaging. SciPy and MNE
  agree exactly in the proof run; Leadline is within 5.5e-12 absolute and 4.6e-13 relative. Gap framing, chunk
  boundaries, short stretches, clipping, flat runs, filter settling at recording starts and ends and around gaps,
  backward onset overlaps, margin capping, Nyquist-incomplete bands and cancellation have synthetic engine tests.

## 8. Limits

- No writing of EDF files. No EDF+ `@@` channel links in the UI (texts are kept as is).
- Annotations are only recognised in `+` files; a plain EDF signal labelled `EDF Annotations` is drawn as a signal.
- Channel kinds come from labels, units and rates; a non-EEG channel with an EEG-like label, voltage unit and EEG
  rate is filtered as EEG.
- BioSemi Status triggers are decoded only for the narrow layout in section 4. Any other Status-like channel is
  still drawn as a number.
- Not a medical device; nothing here is validated for diagnosis.
