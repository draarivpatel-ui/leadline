/** Times as the page writes them. */
export function hms(s: number) {
  const sign = s < 0 ? '−' : '';
  const whole = Number.isInteger(s);
  // Rounded before it is split, so 59.96 s is a full minute and not 60.0 seconds.
  s = Math.round(Math.abs(s) * 10) / 10;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const ss = whole ? String(sec).padStart(2, '0') : sec.toFixed(1).padStart(4, '0');
  return `${sign}${h}:${String(m).padStart(2, '0')}:${ss}`;
}

export function fmtDuration(s: number) {
  const short = Number(s.toFixed(2));
  if (short < 60) return `${short} s`;
  s = Math.round(s);
  return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`;
}

/** Clock time of a point in the recording, written as the page writes clock times. */
export function clockTimeAt(startMs: number, t: number, tenths = false) {
  const ms = tenths ? Math.round((startMs + t * 1000) / 100) * 100 : startMs + t * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const clock = d.toISOString().slice(11, 19);
  if (!tenths) return clock;
  const tenth = Math.floor((ms % 1000) / 100);
  return tenth ? `${clock}.${tenth}` : clock;
}
