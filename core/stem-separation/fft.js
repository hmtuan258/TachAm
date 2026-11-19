// Mixed-radix complex FFT (factors 4, 2, 3, 5) used by the stem separation STFT.
// Forward transform, no scaling. Inverse = conj(fft(conj(x))) / n.

function factorize(n) {
    const factors = [];
    let rest = n;
    for (const p of [4, 2, 3, 5]) {
        while (rest % p === 0) {
            factors.push(p);
            rest /= p;
        }
    }
    if (rest !== 1) throw new Error(`Unsupported FFT size ${n} (only factors 2, 3, 5).`);
    return factors;
}

/**
 * @param {number} n
 * @returns {(inRe: Float64Array, inIm: Float64Array, outRe: Float64Array, outIm: Float64Array) => void}
 */
function makeFft(n) {
    const factors = factorize(n);
    const cosT = new Float64Array(n);
    const sinT = new Float64Array(n);
    for (let k = 0; k < n; k++) {
        cosT[k] = Math.cos(-2 * Math.PI * k / n);
        sinT[k] = Math.sin(-2 * Math.PI * k / n);
    }
    const S3 = Math.sin(-2 * Math.PI / 3);
    const sr = new Float64Array(8);
    const si = new Float64Array(8);

    function rec(inRe, inIm, inOff, stride, outRe, outIm, outOff, len, fi) {
        if (len === 1) {
            outRe[outOff] = inRe[inOff];
            outIm[outOff] = inIm[inOff];
            return;
        }
        const p = factors[fi];
        const m = len / p;
        for (let q = 0; q < p; q++) rec(inRe, inIm, inOff + q * stride, stride * p, outRe, outIm, outOff + q * m, m, fi + 1);
        const tw = n / len;
        for (let k = 0; k < m; k++) {
            for (let q = 0; q < p; q++) {
                const o = outOff + q * m + k;
                const xr = outRe[o];
                const xi = outIm[o];
                if (q === 0 || k === 0) {
                    sr[q] = xr;
                    si[q] = xi;
                    continue;
                }
                const idx = q * k * tw;
                const c = cosT[idx];
                const s = sinT[idx];
                sr[q] = xr * c - xi * s;
                si[q] = xr * s + xi * c;
            }
            const o0 = outOff + k;
            if (p === 4) {
                const t0r = sr[0] + sr[2], t0i = si[0] + si[2], t1r = sr[0] - sr[2], t1i = si[0] - si[2];
                const t2r = sr[1] + sr[3], t2i = si[1] + si[3], t3r = sr[1] - sr[3], t3i = si[1] - si[3];
                outRe[o0] = t0r + t2r; outIm[o0] = t0i + t2i;
                outRe[o0 + m] = t1r + t3i; outIm[o0 + m] = t1i - t3r;
                outRe[o0 + 2 * m] = t0r - t2r; outIm[o0 + 2 * m] = t0i - t2i;
                outRe[o0 + 3 * m] = t1r - t3i; outIm[o0 + 3 * m] = t1i + t3r;
            } else if (p === 2) {
                outRe[o0] = sr[0] + sr[1]; outIm[o0] = si[0] + si[1];
                outRe[o0 + m] = sr[0] - sr[1]; outIm[o0 + m] = si[0] - si[1];
            } else if (p === 3) {
                const ar = sr[1] + sr[2], ai = si[1] + si[2], dr = sr[1] - sr[2], di = si[1] - si[2];
                const t1r = sr[0] - 0.5 * ar, t1i = si[0] - 0.5 * ai;
                outRe[o0] = sr[0] + ar; outIm[o0] = si[0] + ai;
                outRe[o0 + m] = t1r - S3 * di; outIm[o0 + m] = t1i + S3 * dr;
                outRe[o0 + 2 * m] = t1r + S3 * di; outIm[o0 + 2 * m] = t1i - S3 * dr;
            } else {
                for (let r = 0; r < p; r++) {
                    let ar = 0, ai = 0;
                    for (let q = 0; q < p; q++) {
                        const idx = ((q * r) % p) * (n / p);
                        ar += sr[q] * cosT[idx] - si[q] * sinT[idx];
                        ai += sr[q] * sinT[idx] + si[q] * cosT[idx];
                    }
                    outRe[o0 + r * m] = ar;
                    outIm[o0 + r * m] = ai;
                }
            }
        }
    }

    return (inRe, inIm, outRe, outIm) => rec(inRe, inIm, 0, 1, outRe, outIm, 0, n, 0);
}

module.exports = { makeFft };
