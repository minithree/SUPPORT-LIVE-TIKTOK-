/**
 * Wraps raw signed 16-bit little-endian PCM bytes with a 44-byte RIFF/WAVE header.
 * Default format matches OpenRouter HeyGen PCM output: 44100Hz, mono, 16-bit.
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
