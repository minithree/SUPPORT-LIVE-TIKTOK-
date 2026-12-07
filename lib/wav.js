/**
 * Wraps raw signed 16-bit little-endian PCM bytes with a 44-byte RIFF/WAVE header.
 * Default format matches the local TTS PCM output: 44100Hz, mono, 16-bit.
 */
export function buildWavBuffer(
  pcmData,
  sampleRate = 44100,
  numChannels = 1,
  bitsPerSample = 16
) {
  const pcmBuffer = Buffer.isBuffer(pcmData) ? pcmData : Buffer.from(pcmData);

  // If upstream already returned a valid RIFF/WAVE header, do not double-wrap it.
  if (
    pcmBuffer.length >= 44 &&
    pcmBuffer.toString('ascii', 0, 4) === 'RIFF' &&
    pcmBuffer.toString('ascii', 8, 12) === 'WAVE'
  ) {
    return pcmBuffer;
  }

  const header = Buffer.alloc(44);
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = pcmBuffer.length;
  const chunkSize = 36 + dataSize;

  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(chunkSize, 4);
  header.write('WAVE', 8, 4, 'ascii');
  header.write('fmt ', 12, 4, 'ascii');
  header.writeUInt32LE(16, 16); // Subchunk1Size for PCM
  header.writeUInt16LE(1, 20); // AudioFormat: 1 = PCM
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 4, 'ascii');
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBuffer]);
}

export function pcmToWavBase64(
  pcmData,
  sampleRate = 44100,
  numChannels = 1,
  bitsPerSample = 16
) {
  const wav = buildWavBuffer(pcmData, sampleRate, numChannels, bitsPerSample);
  return wav.toString('base64');
}

/**
 * Detects audio container returned by a TTS service (WAV, MP3, OGG, or raw PCM).
 * Returns `{ audioBase64, wavBase64, audioMime }`.
 */
export function encodeTtsAudioPayload(rawData, contentType = '') {
  const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
  const mimeLower = String(contentType || '').toLowerCase();

  const isWav =
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WAVE';
  if (isWav || mimeLower.includes('audio/wav') || mimeLower.includes('audio/x-wav')) {
    const b64 = buf.toString('base64');
    return { audioBase64: b64, wavBase64: b64, audioMime: 'audio/wav' };
  }

  const isId3 = buf.length >= 3 && buf.toString('ascii', 0, 3) === 'ID3';
  const isMp3Sync = buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
  if (isId3 || isMp3Sync || mimeLower.includes('mpeg') || mimeLower.includes('mp3')) {
    return {
      audioBase64: buf.toString('base64'),
      wavBase64: null,
      audioMime: 'audio/mpeg',
    };
  }

  const isOgg = buf.length >= 4 && buf.toString('ascii', 0, 4) === 'OggS';
  if (isOgg || mimeLower.includes('ogg') || mimeLower.includes('opus')) {
    return {
      audioBase64: buf.toString('base64'),
      wavBase64: null,
      audioMime: 'audio/ogg',
    };
  }

  const wavB64 = pcmToWavBase64(buf, 44100, 1, 16);
  return { audioBase64: wavB64, wavBase64: wavB64, audioMime: 'audio/wav' };
}

export const encodeOpenRouterAudioPayload = encodeTtsAudioPayload;
