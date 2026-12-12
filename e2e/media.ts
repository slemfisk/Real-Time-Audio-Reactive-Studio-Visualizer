/** Test media for the browser smoke tests: a synthetic WAV stem and a minimal MP4 reader. */

/**
 * A 16-bit stereo WAV: a 55 Hz kick on every beat and a chord that changes every bar, so the
 * beat-grid analysis finds the tempo and bar 1 exactly (see src/audio/beatGrid.test.ts).
 */
export function synthWav(bpm: number, durationSec: number, sampleRate = 44_100): Buffer {
  const length = Math.round(durationSec * sampleRate);
  const mono = new Float32Array(length);
  const beatSec = 60 / bpm;
  const chords = [
    [220, 277.2, 329.6],
    [196, 246.9, 293.7],
  ];
  for (let k = 0; ; k++) {
    const start = Math.round(k * beatSec * sampleRate);
    if (start >= length) break;
    for (let i = 0; i < 0.18 * sampleRate && start + i < length; i++) {
      const t = i / sampleRate;
      mono[start + i] += 0.8 * Math.sin(2 * Math.PI * 55 * t) * Math.exp(-t * 22);
    }
  }
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const chord = chords[Math.floor(t / (beatSec * 4)) % chords.length];
    for (const f of chord) mono[i] += 0.06 * Math.sin(2 * Math.PI * f * t);
  }

  const channels = 2;
  const dataBytes = length * channels * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < length; i++) {
    const s = Math.max(-1, Math.min(1, mono[i]));
    const v = Math.round(s * 32_767);
    buf.writeInt16LE(v, 44 + i * 4);
    buf.writeInt16LE(v, 46 + i * 4);
  }
  return buf;
}

export interface Mp4Track {
  handler: string;
  timescale: number;
  /** Media duration in timescale units (mdhd). */
  duration: number;
  sampleCount: number;
  /** Distinct sample durations in the stts table (one entry = constant frame rate). */
  sampleDeltas: number[];
  width?: number;
  height?: number;
  codec: string;
}

export interface Mp4Info {
  brand: string;
  tracks: Mp4Track[];
}

interface Box {
  type: string;
  start: number; // payload start
  end: number;
}

function boxes(buf: Buffer, from: number, to: number): Box[] {
  const out: Box[] = [];
  let p = from;
  while (p + 8 <= to) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    let header = 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(p + 8));
      header = 16;
    } else if (size === 0) {
      size = to - p;
    }
    if (size < header || p + size > to) throw new Error(`Malformed MP4 box "${type}" at ${p}`);
    out.push({ type, start: p + header, end: p + size });
    p += size;
  }
  return out;
}

function child(buf: Buffer, parent: Box, type: string): Box {
  const found = boxes(buf, parent.start, parent.end).find((b) => b.type === type);
  if (!found) throw new Error(`MP4 box "${type}" missing inside "${parent.type}"`);
  return found;
}

/** Reads the track tables of a progressive (non-fragmented) MP4. */
export function readMp4(buf: Buffer): Mp4Info {
  const top = boxes(buf, 0, buf.length);
  const ftyp = top.find((b) => b.type === 'ftyp');
  const moov = top.find((b) => b.type === 'moov');
  if (!ftyp || !moov) throw new Error(`Not an MP4: top-level boxes ${top.map((b) => b.type).join(',')}`);

  const tracks: Mp4Track[] = [];
  for (const trak of boxes(buf, moov.start, moov.end).filter((b) => b.type === 'trak')) {
    const mdia = child(buf, trak, 'mdia');
    const hdlr = child(buf, mdia, 'hdlr');
    const handler = buf.toString('ascii', hdlr.start + 8, hdlr.start + 12);
    const mdhd = child(buf, mdia, 'mdhd');
    const v1 = buf[mdhd.start] === 1;
    const timescale = buf.readUInt32BE(mdhd.start + (v1 ? 20 : 12));
    const duration = v1 ? Number(buf.readBigUInt64BE(mdhd.start + 24)) : buf.readUInt32BE(mdhd.start + 16);
    const stbl = child(buf, child(buf, mdia, 'minf'), 'stbl');

    const stsz = child(buf, stbl, 'stsz');
    const sampleCount = buf.readUInt32BE(stsz.start + 8);

    const stts = child(buf, stbl, 'stts');
    const entries = buf.readUInt32BE(stts.start + 4);
    const deltas = new Set<number>();
    for (let i = 0; i < entries; i++) deltas.add(buf.readUInt32BE(stts.start + 8 + i * 8 + 4));

    const stsd = child(buf, stbl, 'stsd');
    const entry = boxes(buf, stsd.start + 8, stsd.end)[0];
    const track: Mp4Track = {
      handler,
      timescale,
      duration,
      sampleCount,
      sampleDeltas: [...deltas],
      codec: entry?.type ?? '?',
    };
    if (handler === 'vide' && entry) {
      track.width = buf.readUInt16BE(entry.start + 24);
      track.height = buf.readUInt16BE(entry.start + 26);
    }
    tracks.push(track);
  }
  return { brand: buf.toString('ascii', ftyp.start, ftyp.start + 4), tracks };
}
