/**
 * Sonora audio utilities.
 *
 * Parses Piper's 16-bit PCM mono WAV into Float32, trims near-silent samples
 * at the start/end, applies gain, appends trailing silence, re-encodes.
 */
const AudioUtils = (() => {

  /**
   * Parse a WAV blob into { samples: Float32Array in [-1,1], sampleRate }.
   * Handles the standard Piper/VITS output shape: 44-byte header, mono, 16-bit PCM.
   */
  async function parseWav(blob) {
    const buf = await blob.arrayBuffer();
    const view = new DataView(buf);
    // Sanity check "RIFF" / "WAVE".
    const riff = view.getUint32(0, true);
    const wave = view.getUint32(8, true);
    if (riff !== 0x46464952 || wave !== 0x45564157) {
      throw new Error('Not a RIFF/WAVE file');
    }
    const sampleRate = view.getUint32(24, true);
    const bits = view.getUint16(34, true);
    // Walk chunks to find "data".
    let off = 12;
    let dataStart = -1;
    let dataSize = 0;
    while (off < view.byteLength - 8) {
      const chunkId = view.getUint32(off, true);
      const chunkSize = view.getUint32(off + 4, true);
      if (chunkId === 0x61746164) {   // "data"
        dataStart = off + 8;
        dataSize = chunkSize;
        break;
      }
      off += 8 + chunkSize;
    }
    if (dataStart < 0) throw new Error('No data chunk');

    const numSamples = Math.floor(dataSize / (bits / 8));
    const samples = new Float32Array(numSamples);
    if (bits === 16) {
      for (let i = 0; i < numSamples; i++) {
        samples[i] = view.getInt16(dataStart + i * 2, true) / 32768;
      }
    } else if (bits === 32) {
      for (let i = 0; i < numSamples; i++) {
        samples[i] = view.getFloat32(dataStart + i * 4, true);
      }
    } else {
      throw new Error(`Unsupported bit depth: ${bits}`);
    }
    return { samples, sampleRate };
  }

  /**
   * Find the first/last indices of non-silent samples using an amplitude threshold.
   */
  function findContentBounds(samples, threshold = 0.006) {
    let start = 0;
    let end = samples.length - 1;
    while (start < samples.length && Math.abs(samples[start]) < threshold) start++;
    while (end > start && Math.abs(samples[end]) < threshold) end--;
    return { start, end };
  }

  /**
   * Trim silence, apply gain, append a trailing pause.
   * Opts:
   *   leadingPadMs    - keep this much silence at start (default 10ms)
   *   trailingPadMs   - keep this much silence at natural end (default 20ms)
   *   trailingPauseMs - EXTRA silence appended after that (for paragraph/chapter ends)
   *   gain            - linear gain multiplier (default 1.0)
   *   threshold       - silence threshold 0..1 (default 0.006)
   */
  function processSamples(samples, sampleRate, opts = {}) {
    const {
      leadingPadMs = 10,
      trailingPadMs = 20,
      trailingPauseMs = 0,
      gain = 1.0,
      threshold = 0.006,
    } = opts;

    const { start, end } = findContentBounds(samples, threshold);
    if (end <= start) {
      // All silence; return a tiny click of zeros to keep the audio element happy.
      return new Float32Array(Math.max(1, Math.round(sampleRate * 0.02)));
    }
    const contentLen = end - start + 1;
    const lead = Math.round((leadingPadMs / 1000) * sampleRate);
    const trail = Math.round((trailingPadMs / 1000) * sampleRate);
    const extra = Math.round((trailingPauseMs / 1000) * sampleRate);
    const out = new Float32Array(lead + contentLen + trail + extra);
    // Short fade-in / fade-out to avoid clicks.
    const fade = Math.min(Math.round(sampleRate * 0.004), Math.floor(contentLen / 4));
    for (let i = 0; i < contentLen; i++) {
      let s = samples[start + i] * gain;
      // Fade-in
      if (i < fade) s *= i / fade;
      // Fade-out
      else if (i >= contentLen - fade) s *= (contentLen - 1 - i) / fade;
      if (s > 1) s = 1; else if (s < -1) s = -1;
      out[lead + i] = s;
    }
    return out;
  }

  /**
   * Encode a Float32Array back into a 16-bit mono WAV blob.
   */
  function makeWavBlob(samples, sampleRate) {
    const length = samples.length;
    const header = 44;
    const buffer = new ArrayBuffer(header + length * 2);
    const view = new DataView(buffer);
    view.setUint32(0,  0x46464952, true);        // "RIFF"
    view.setUint32(4,  buffer.byteLength - 8, true);
    view.setUint32(8,  0x45564157, true);        // "WAVE"
    view.setUint32(12, 0x20746d66, true);        // "fmt "
    view.setUint32(16, 16, true);                // fmt chunk size
    view.setUint16(20, 1, true);                 // PCM
    view.setUint16(22, 1, true);                 // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);    // byte rate
    view.setUint16(32, 2, true);                 // block align
    view.setUint16(34, 16, true);                // bits
    view.setUint32(36, 0x61746164, true);        // "data"
    view.setUint32(40, length * 2, true);
    for (let i = 0; i < length; i++) {
      let s = samples[i];
      if (s > 1) s = 1; else if (s < -1) s = -1;
      view.setInt16(header + i * 2, (s * 32767) | 0, true);
    }
    return new Blob([buffer], { type: 'audio/wav' });
  }

  /**
   * Convenience: take a raw Piper WAV blob and return an enhanced one.
   */
  async function enhanceWav(blob, opts) {
    const { samples, sampleRate } = await parseWav(blob);
    const processed = processSamples(samples, sampleRate, opts);
    return makeWavBlob(processed, sampleRate);
  }

  return { parseWav, processSamples, makeWavBlob, enhanceWav };
})();
