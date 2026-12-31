# Changelog

## 0.1.12

- Keeps montage rows stable when an electrode was recorded more than once, using the first lead in a long recognized voltage spelling and naming unused scalp leads.
- Reads the written precision of EDF+ record starts and durations before warning about drift smaller than half a sample, and says plainly when overlapping starts hide recorded samples.
- Shows cursor values with the same precision for every recognized spelling of a voltage unit while keeping the unit text from the file.
- Restarts unchanged-sample quality counts at every recording break, including breaks exactly between processing pieces.
- Warns once when a channel calibration is nonfinite, vanishes to zero, or has steps smaller than half the checked 32 bit display spacing.
