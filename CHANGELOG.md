# Changelog

## 0.1.12

- For electrodes recorded more than once, derived montages use the first lead in a previously recognized voltage spelling and name unused scalp leads, preserving the rows that v0.1.10 recognized.
- Shows cursor values with the same precision for every recognized spelling of a voltage unit while keeping the unit text from the file.
- Restarts unchanged-sample quality counts at recording breaks, including breaks within one sample of a processing-piece edge.
- Warns once when a channel calibration is nonfinite, vanishes to zero, or has steps smaller than half the checked 32 bit display spacing.
