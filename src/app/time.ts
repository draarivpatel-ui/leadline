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

/** Clock time of a point in the recording, cut to the second as the page writes clock times. With tenths, a
 *  point between two seconds also gets its tenth, cut too, so it never names a later second than the page. */
export function clockTimeAt(startMs: number, t: number, tenths = false) {
  // The small part keeps a sum such as 0.7 s, stored as 0.6999..., in its own tenth.
  const ms = Math.floor(startMs + t * 1000 + 1e-3);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const text = d.toISOString();
  return tenths && ms % 1000 !== 0 ? text.slice(11, 21) : text.slice(11, 19);
}
