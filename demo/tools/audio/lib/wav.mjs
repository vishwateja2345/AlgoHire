/* WAV and raw-float files for the audio builder: streaming, 24-bit with seeded TPDF dither, optional hash-only mode (used to prove determinism without writing twice). */
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, writeSync, fstatSync } from 'node:fs';
import { Noise } from './rng.mjs';
import { SR } from './dsp.mjs';

const FULL24 = 8388607;

export class WavWriter {
  /** file = null for hash-only; bits 16 or 24 */
  constructor(file, { bits = 24, rate = SR, seed = 1 } = {}) {
    this.file = file;
    this.bits = bits;
    this.rate = rate;
    this.bytes = bits / 8;
    this.fd = file ? openSync(file, 'w') : null;
    this.dataBytes = 0;
    this.frames = 0;
    this.peak = 0;
    this.over = 0;
    this.hash = createHash('sha256');
    this.noise = new Noise(seed);
    if (this.fd !== null) writeSync(this.fd, Buffer.alloc(44));
    this.buf = Buffer.alloc(0);
  }
  /** L and R are Float32Array; writes n frames from offset 0 */
  write(L, R, n) {
    const bytes = this.bytes;
    const need = n * 2 * bytes;
    if (this.buf.length < need) this.buf = Buffer.alloc(need);
    const buf = this.buf;
    const scale = this.bits === 24 ? FULL24 : 32767;
    const lo = -scale - 1;
    const nz = this.noise;
    let o = 0;
    let peak = this.peak;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < 2; c++) {
        const x = c === 0 ? L[i] : R[i];
        const ax = x < 0 ? -x : x;
        if (ax > peak) peak = ax;
        if (ax > 1) this.over++;
        const d = (nz.next() + nz.next()) * 0.5;
        let q = Math.round(x * scale + d);
        if (q > scale) q = scale;
        else if (q < lo) q = lo;
        if (bytes === 3) {
          buf[o++] = q & 255;
          buf[o++] = (q >> 8) & 255;
          buf[o++] = (q >> 16) & 255;
        } else {
          buf[o++] = q & 255;
          buf[o++] = (q >> 8) & 255;
        }
      }
    }
    this.peak = peak;
    const chunk = buf.subarray(0, need);
    this.hash.update(chunk);
    if (this.fd !== null) writeSync(this.fd, chunk);
    this.dataBytes += need;
    this.frames += n;
  }
  close() {
    if (this.fd !== null) {
      const h = Buffer.alloc(44);
      h.write('RIFF', 0);
      h.writeUInt32LE(36 + this.dataBytes, 4);
      h.write('WAVE', 8);
      h.write('fmt ', 12);
      h.writeUInt32LE(16, 16);
      h.writeUInt16LE(1, 20);
      h.writeUInt16LE(2, 22);
      h.writeUInt32LE(this.rate, 24);
      h.writeUInt32LE(this.rate * 2 * this.bytes, 28);
      h.writeUInt16LE(2 * this.bytes, 32);
      h.writeUInt16LE(this.bits, 34);
      h.write('data', 36);
      h.writeUInt32LE(this.dataBytes, 40);
      writeSync(this.fd, h, 0, 44, 0);
      closeSync(this.fd);
      this.fd = null;
    }
    return { frames: this.frames, peak: this.peak, over: this.over, sha256: this.hash.digest('hex') };
  }
}

/** random-access reader for the PCM WAVs this builder writes (16 or 24 bit, stereo) */
export class WavReader {
  constructor(file) {
    this.fd = openSync(file, 'r');
    const head = Buffer.alloc(4096);
    const got = readSync(this.fd, head, 0, 4096, 0);
    if (head.toString('latin1', 0, 4) !== 'RIFF') throw new Error(`${file}: not a RIFF file`);
    let p = 12;
    this.dataPos = -1;
    while (p + 8 <= got) {
      const id = head.toString('latin1', p, p + 4);
      const size = head.readUInt32LE(p + 4);
      if (id === 'fmt ') {
        this.format = head.readUInt16LE(p + 8);
        this.channels = head.readUInt16LE(p + 10);
        this.rate = head.readUInt32LE(p + 12);
        this.bits = head.readUInt16LE(p + 22);
      } else if (id === 'data') {
        this.dataPos = p + 8;
        this.dataBytes = Math.min(size, fstatSync(this.fd).size - this.dataPos);
        break;
      }
      p += 8 + size + (size & 1);
    }
    if (this.dataPos < 0) throw new Error(`${file}: no data chunk`);
    this.bytes = this.bits / 8;
    this.frames = Math.floor(this.dataBytes / (this.bytes * this.channels));
    this.file = file;
  }
  /** reads frames [start, start+n) into L and R (Float32Array, filled from index 0); returns frames read */
  read(start, n, L, R) {
    const have = Math.max(0, Math.min(n, this.frames - start));
    const fb = this.bytes * this.channels;
    const buf = Buffer.alloc(have * fb);
    readSync(this.fd, buf, 0, buf.length, this.dataPos + start * fb);
    let o = 0;
    const div = this.bits === 24 ? 8388608 : 32768;
    for (let i = 0; i < have; i++) {
      for (let c = 0; c < this.channels; c++) {
        let v;
        if (this.format === 3 && this.bits === 32) {
          v = buf.readFloatLE(o);
          o += 4;
          if (c === 0) L[i] = v;
          else if (c === 1) R[i] = v;
          continue;
        }
        if (this.bytes === 3) {
          v = buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16);
          if (v & 0x800000) v |= ~0xffffff;
        } else {
          v = buf.readInt16LE(o);
        }
        o += this.bytes;
        if (c === 0) L[i] = v / div;
        else if (c === 1) R[i] = v / div;
      }
      if (this.channels === 1) R[i] = L[i];
    }
    for (let i = have; i < n; i++) L[i] = R[i] = 0;
    return have;
  }
  close() {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }
}

/** interleaved float32 scratch file (the un-normalised music between the two passes) */
export class RawWriter {
  constructor(file) {
    this.fd = openSync(file, 'w');
    this.frames = 0;
  }
  write(L, R, n) {
    const ab = new ArrayBuffer(n * 8);
    const f = new Float32Array(ab);
    for (let i = 0; i < n; i++) {
      f[2 * i] = L[i];
      f[2 * i + 1] = R[i];
    }
    writeSync(this.fd, Buffer.from(ab));
    this.frames += n;
  }
  close() {
    closeSync(this.fd);
  }
}

export class RawReader {
  constructor(file) {
    this.fd = openSync(file, 'r');
    this.frames = fstatSync(this.fd).size / 8;
  }
  read(start, n, L, R) {
    const have = Math.max(0, Math.min(n, this.frames - start));
    const ab = new ArrayBuffer(have * 8);
    readSync(this.fd, Buffer.from(ab), 0, have * 8, start * 8);
    const f = new Float32Array(ab);
    for (let i = 0; i < have; i++) {
      L[i] = f[2 * i];
      R[i] = f[2 * i + 1];
    }
    for (let i = have; i < n; i++) L[i] = R[i] = 0;
    return have;
  }
  close() {
    closeSync(this.fd);
  }
}
