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

export function fmtBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  // Carry into MB before rounding so 1048575 B prints "1.0 MB" instead of "1024.0 KB".
  if (kb < 1023.95) return `${kb.toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}
