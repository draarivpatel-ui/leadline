# Changelog

## 0.2.0

- The Channels choice beside Montage can hide rows of the current montage. The picker has a checkbox for every row, a filter, All and None, and the shown count.
- Hidden rows are display choices only: the file, average reference, spectrogram, Power, scales, marks and annotations do not change. Choices belong to their montage and a new file shows every row.
- Fewer shown rows share the trace height. The page and saved picture say how many rows are shown, and choosing none leaves a clear sentence instead of an empty chart.

## 0.1.16

- Channels marked bad are left out of the average reference. Their rows stay in place against the reference of the good channels, and Power, the spectrogram and the saved picture use that same reference.
- The File panel and saved picture say how many good channels are left in the average. If every channel in it is bad, no average is applied and the words say the traces are shown as recorded.
- With large browser text, the gain stepper and sensitivity choice share one height and stay on one line when their row has room, so the top bar no longer takes extra height from the traces.
- The large-text layout check now compares the real ordinary control geometry and fails if the bar grows through gaps, padding, labels or control heights.

## 0.1.15

- With large browser text, choice boxes and number fields grow to fit their text, and the panel tabs wrap so Annotations, Power and File can all be reached.
- With large browser text on a laptop, the panel stays beside the traces at its usual width, and at very large sizes the facts in the File panel stand one under the other.
- Changing the browser's text size with a file open now redraws the channel rows at once. Larger text means taller rows, so fewer channels fit on the screen and you scroll to see the rest.
- The Samples menu stays inside a narrow window.
- On a phone with the panel open, moving by keyboard can bring a control above the panel.

## 0.1.14

- One channel can be made larger or smaller on its own by buttons, keys or a mouse drag. Reset row scales in the File panel puts all rows back on the shared scale without moving the page.
- A channel can be marked bad. It stays in place, is drawn more quietly, is left out of Power comparisons, and a bad electrode marks the bipolar pairs using it. When Power choices remain but none is chosen, the panel says to choose one.
- The saved picture shows row scales and bad channel marks. Its facts name every adjusted row with its scale and the first three bad rows, count the other bad rows, and name a bad spectrogram channel.
- Moving by keyboard and editing a row bring it into view. Escape can hide row buttons, and the buttons travel with their row during touch scrolling.
- In the channel list and trace field, browser key combinations stay with the browser. Reversing wheel direction across the label and trace columns keeps names beside their signals.
- Dense phone rows keep short channel names readable. Reset, a new file and a montage change end an unfinished row drag and clear a waiting row announcement.
