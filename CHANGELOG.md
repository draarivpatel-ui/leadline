# Changelog

## 0.1.12

- Uses the duplicate electrode lead that matches the other leads in unit, sample rate and reference for derived montages, and names a lead left out.
- Warns once when EDF+ record starts drift by less than half a sample, including overlapping starts, without splitting the recording.
- Shows cursor values with the same precision for every recognized spelling of a voltage unit while keeping the unit text from the file.
- Restarts unchanged-sample quality counts at every recording break, including breaks shorter than one sample on a slower channel.
- Warns once when a channel calibration cannot be represented in the 32 bit display samples.
