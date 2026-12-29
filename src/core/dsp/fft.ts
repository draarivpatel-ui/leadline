/**
 * Iterative radix-2 Cooley-Tukey FFT on separate real and imaginary arrays (textbook algorithm).
 * Length must be a power of two. Twiddles are cached per size: those of the stage that joins blocks of `half` values
 * stand from `half` on, next to each other.
 */
const cache = new Map<number, { cos: Float64Array; sin: Float64Array; rev: Uint32Array }>();

export function isPowerOfTwo(n: number): boolean {
  return n >= 1 && (n & (n - 1)) === 0;
}

export function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function tables(n: number) {
  let t = cache.get(n);
  if (!t) {
    const cos = new Float64Array(n);
    const sin = new Float64Array(n);
    for (let half = 1; half < n; half <<= 1) {
      const step = n / 2 / half;
      for (let k = 0; k < half; k++) {
        cos[half + k] = Math.cos((2 * Math.PI * (k * step)) / n);
        sin[half + k] = -Math.sin((2 * Math.PI * (k * step)) / n);
      }
    }
    const bits = Math.log2(n);
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      rev[i] = r;
    }
    t = { cos, sin, rev };
    cache.set(n, t);
  }
  return t;
}

/**
 * In-place forward FFT: X[k] = sum x[n] exp(-2 pi i k n / N). With `keep`, only X[0] to X[keep - 1] are worked out, to
 * the same bits; the rest of the arrays is left in between.
 */
export function fft(re: Float64Array, im: Float64Array, keep = re.length): void {
  const n = re.length;
  if (!isPowerOfTwo(n) || im.length !== n) throw new RangeError('FFT length must be a power of two.');
  const { cos, sin, rev } = tables(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }
  let half = 1;
  // Two stages in one pass over the arrays. Every value goes through the same steps as in two passes.
  for (; half * 2 < n && half * 2 < keep; half <<= 2) {
    const two = half * 2;
    for (let start = 0; start < n; start += two * 2) {
      for (let k = 0; k < half; k++) {
        const a = start + k;
        const b = a + half;
        const c = a + two;
        const d = c + half;
        let wr = cos[half + k];
        let wi = sin[half + k];
        let tr = re[b] * wr - im[b] * wi;
        let ti = re[b] * wi + im[b] * wr;
        const br = re[a] - tr;
        const bi = im[a] - ti;
        const ar = re[a] + tr;
        const ai = im[a] + ti;
        tr = re[d] * wr - im[d] * wi;
        ti = re[d] * wi + im[d] * wr;
        const dr = re[c] - tr;
        const di = im[c] - ti;
        const cr = re[c] + tr;
        const ci = im[c] + ti;
        wr = cos[two + k];
        wi = sin[two + k];
        tr = cr * wr - ci * wi;
        ti = cr * wi + ci * wr;
        re[a] = ar + tr;
        im[a] = ai + ti;
        re[c] = ar - tr;
        im[c] = ai - ti;
        wr = cos[two + half + k];
        wi = sin[two + half + k];
        tr = dr * wr - di * wi;
        ti = dr * wi + di * wr;
        re[b] = br + tr;
        im[b] = bi + ti;
        re[d] = br - tr;
        im[d] = bi - ti;
      }
    }
  }
  for (; half < n; half <<= 1) {
    const count = Math.min(half, keep);
    const both = half < keep;
    for (let start = 0; start < n; start += half * 2) {
      for (let k = 0; k < count; k++) {
        const a = start + k;
        const b = a + half;
        const wr = cos[half + k];
        const wi = sin[half + k];
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        if (both) {
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
        }
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}
