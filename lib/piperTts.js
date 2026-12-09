import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildWavBuffer } from './wav.js';
import { splitContinuousByPunctuation } from './msedgeTts.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_LOCAL_DIR = path.resolve(__dirname, '..', 'tts_local');

export const DEFAULT_PIPER_VOICE = 'vi_VN-25hours_single-low';

export const PIPER_VOICES = [
  {
    id: 'vi_VN-25hours_single-low',
    label: 'Piper Local · Tiếng Việt 25h (Offline CPU)',
    sampleRate: 16000,
  },
  {
    id: 'vi_VN-vivos-x_low',
    label: 'Piper Local · VIVOS Tiếng Việt (Offline CPU)',
    sampleRate: 16000,
  },
];

export function resolvePiperPaths(voiceId = DEFAULT_PIPER_VOICE, localDir = DEFAULT_LOCAL_DIR) {
  const spec = PIPER_VOICES.find((v) => v.id === voiceId) || PIPER_VOICES[0];
  return {
    voiceId: spec.id,
    sampleRate: spec.sampleRate,
    binaryPath: path.join(localDir, 'piper', 'piper'),
    modelPath: path.join(localDir, `${spec.id}.onnx`),
    configPath: path.join(localDir, `${spec.id}.onnx.json`),
  };
}

export function isPiperAvailable(voiceId = DEFAULT_PIPER_VOICE, { localDir = DEFAULT_LOCAL_DIR, existsFn = fs.existsSync } = {}) {
  const paths = resolvePiperPaths(voiceId, localDir);
  if (existsFn(paths.binaryPath) && existsFn(paths.modelPath)) {
    return true;
  }
  return PIPER_VOICES.some((v) => {
    const p = resolvePiperPaths(v.id, localDir);
    return existsFn(p.binaryPath) && existsFn(p.modelPath);
  });
}

function readSampleRate(configPath, fallbackRate) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const rate = Number(parsed?.audio?.sample_rate);
    return Number.isFinite(rate) && rate >= 8000 ? rate : fallbackRate;
  } catch {
    return fallbackRate;
  }
}

function runPiperChunk({ binaryPath, modelPath, text, lengthScale, timeoutMs, execFileFn }) {
  return new Promise((resolve, reject) => {
    const child = execFileFn(
      binaryPath,
      ['--model', modelPath, '--length_scale', String(lengthScale), '--output-raw'],
      {
        encoding: 'buffer',
        maxBuffer: 16 * 1024 * 1024,
        timeout: timeoutMs,
      },
      (err, stdout) => {
        if (err) {
          reject(new Error(`Piper Local TTS lỗi: ${err.message || 'thất bại'}`));
          return;
        }
        if (!stdout || stdout.length === 0) {
          reject(new Error('Piper Local TTS trả về dữ liệu rỗng.'));
          return;
        }
        resolve(Buffer.from(stdout));
      }
    );

    if (child?.stdin) {
      child.stdin.write(`${text}\n`);
      child.stdin.end();
    }
  });
}

/**
 * Synthesizes Vietnamese speech 100% locally & offline using Piper ONNX neural voice.
 */
export async function synthesizePiperLocal({
  text,
  voice = DEFAULT_PIPER_VOICE,
  speed = 1,
  timeoutMs = 15000,
  localDir = DEFAULT_LOCAL_DIR,
  existsFn = fs.existsSync,
  execFileFn = execFile,
}) {
  let paths = resolvePiperPaths(voice, localDir);
  if (!existsFn(paths.binaryPath) || !existsFn(paths.modelPath)) {
    const fallbackVoice = PIPER_VOICES.find((v) => {
      const candidate = resolvePiperPaths(v.id, localDir);
      return existsFn(candidate.binaryPath) && existsFn(candidate.modelPath);
    });
    if (!fallbackVoice) {
      throw new Error('Piper Local chưa được cài đặt hoặc thiếu model .onnx trên máy chủ.');
    }
    paths = resolvePiperPaths(fallbackVoice.id, localDir);
  }

  const chunks = splitContinuousByPunctuation(text, 600);
  if (chunks.length === 0) {
    throw new Error('Nội dung Piper TTS trống.');
  }

  const safeSpeed = Math.max(0.5, Math.min(2.0, Number(speed) || 1));
  const lengthScale = Number((1 / safeSpeed).toFixed(3));
  const sampleRate = readSampleRate(paths.configPath, paths.sampleRate);
  const effectiveTimeout = Math.max(3000, Math.min(30000, Number(timeoutMs) || 15000));

  const audioParts = [];
  for (const chunk of chunks) {
    const pcm = await runPiperChunk({
      binaryPath: paths.binaryPath,
      modelPath: paths.modelPath,
      text: chunk,
      lengthScale,
      timeoutMs: effectiveTimeout,
      execFileFn,
    });
    const wav = buildWavBuffer(pcm, sampleRate, 1, 16);
    audioParts.push(wav.toString('base64'));
  }

  return {
    audioParts,
    audioBase64: audioParts[0] || null,
    wavBase64: audioParts[0] || null,
    audioMime: 'audio/wav',
    usedVoice: paths.voiceId,
  };
}
