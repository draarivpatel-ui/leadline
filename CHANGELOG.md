# Changelog

## 0.2.1

- When the scale line wraps or unfolds, the channel rows fit the trace area again at once. Before, they could keep the old height, which left needless scrolling or a blank strip, and turning the page did not repair it.
- When annotations are added from a file whose signals were left out for their rate, the File panel note says why.
- If a resize moves the focused Channels button into closed Display settings, keyboard focus moves to the Display settings button.

## 0.2.0

- Press Channels and untick rows to hide them. Search by name or number, or show or hide all at once.
- Only the drawing changes. The file, average reference, spectrogram, Power and marks stay the same.
- When few enough rows are left, each one gets more height. The page and saved picture say how many are shown. Choosing none leaves a clear sentence instead of an empty chart.
- Each montage remembers its own choice. Opening another file shows every row again.
- The Channels button is smaller where room is tight, and at some widths it is under Display settings. At ordinary text size this happens with nothing chosen only at about 330 to 350 px, and with a sensitivity or paper speed chosen at several widths from about 810 to 1100 px. With Display settings open at some widths, or with large text, the button can make the bottom bar taller. While rows are hidden there, the closed settings button carries the short count.
- The saved Average reference fact names up to three bad channels left out of the average and counts the rest, even when their rows are hidden.
- Signals of EDF+ and BDF+ files that claim more than 2 million samples a second are now left out, with a warning. If no signal is left, the file is not opened and the page says why. A rate exactly at that limit opens. The spectrogram no longer reserves working memory for a stretch it cannot analyse.
- A full page turn on the epoch grid no longer skips signal when the view starts partway through an epoch.
- The start card names sleep and brain wave recordings. The file button lists the formats it opens and wraps with larger text.
- Open and Samples are easier to tap on a phone without taking space from the traces.

## 0.1.16

- Channels marked bad are left out of the average reference. Their rows stay in place against the reference of the good channels, and Power, the spectrogram and the saved picture use that same reference.
- The saved picture says how many good channels are left in the average. If every channel in it is bad, no average is applied and the File panel and saved picture say the traces are shown as recorded.
- With large browser text, the gain stepper and sensitivity choice share one height and stay on one line when their row has room, so the top bar is lower and the traces get more room.
- In the average view, marking or clearing a bad channel measures the rows in Fit again.
- When every channel in the average is marked bad, the row names lose "-Avg" because the traces are shown as recorded. A recorded name that itself ends in "-AVG" keeps that ending.
- When only one good channel is left in the average, its flat row is left out of Power comparisons.
- A picture saved while the spectrogram is still being read says so.
- With large browser text, each Power band shows A and B side by side with B/A under them.

## 0.1.15

- With large browser text, choice boxes and number fields grow to fit their text, and the panel tabs wrap so Annotations, Power and File can all be reached.
- With large browser text on a laptop, the panel stays beside the traces at its usual width, and at very large sizes the facts in the File panel stand one under the other.
- Changing the browser's text size with a file open now redraws the channel rows at once. Larger text means taller rows, so fewer channels fit on the screen and you scroll to see the rest.
- The Samples menu fits across narrow windows. Close the panel if it covers a choice.
- On a phone with the panel open, moving by keyboard can bring a control above the panel.

## 0.1.14

- One channel can be made larger or smaller on its own by buttons, keys or a mouse drag. Reset row scales in the File panel puts all rows back on the shared scale without moving the page.
- A channel can be marked bad. It stays in place, is drawn more quietly, is left out of Power comparisons, and a bad electrode marks the bipolar pairs using it. When Power choices remain but none is chosen, the panel says to choose one.
- The saved picture shows row scales and bad channel marks. Its facts name every adjusted row with its scale and the first three bad rows, count the other bad rows, and name a bad spectrogram channel.
- Moving by keyboard and editing a row bring it into view. Escape can hide row buttons, and the buttons travel with their row during touch scrolling.
- In the channel list and trace field, browser key combinations stay with the browser. Reversing wheel direction across the label and trace columns keeps names beside their signals.
- Dense phone rows keep short channel names readable. Reset, a new file and a montage change end an unfinished row drag and clear a waiting row announcement.
