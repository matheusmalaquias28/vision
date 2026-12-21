import path from "node:path";
import type { Recipe } from "@vision/recipe";
import { fromRecipePath, projectDir, toRecipePath } from "../paths";
import { ffmpegPath, run, runOrThrow } from "./ffbin";

/**
 * Energia média (dB) de três bandas da fala: grave (< 250 Hz), médio
 * (500–2000 Hz, onde a voz se entende) e agudo (> 3,5 kHz, presença e "ar").
 */
export interface VoiceBands {
  low: number;
  mid: number;
  high: number;
}

/**
 * Equilíbrio de referência da fala, em dB relativos ao médio: um pouco de
 * corpo no grave e o agudo bem abaixo (espectro típico de voz próxima ao
 * microfone). Sala que embola o grave ou microfone abafado fogem disso.
 */
export const VOICE_TARGET = { lowVsMid: -3, highVsMid: -16 } as const;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const r1 = (v: number) => Math.round(v * 10) / 10;

/**
 * Ganhos de equalização (dB) que puxam a voz para o equilíbrio de referência.
 * Conservador: corta no máx. 5 dB / realça no máx. 2 dB no grave e −3/+5 dB
 * no agudo — corrige embolado/abafado sem mudar a voz da pessoa.
 */
export function voiceEqGains(b: VoiceBands): { low: number; high: number } {
  if (![b.low, b.mid, b.high].every(Number.isFinite)) return { low: 0, high: 0 };
  return {
    low: r1(clamp(VOICE_TARGET.lowVsMid - (b.low - b.mid), -5, 2)),
    high: r1(clamp(VOICE_TARGET.highVsMid - (b.high - b.mid), -3, 5)),
  };
}

/**
 * Cadeia do tratamento: tira o ronco (< 80 Hz), reduz ruído, equaliza grave
 * e agudo pelo que foi medido, comprime de leve (fala por igual), suaviza o
 * "s" e normaliza para −14 LUFS (padrão das redes; o −16 de antes ficava baixo).
 */
export function enhanceFilter(gains: { low: number; high: number }): string {
  const parts = ["highpass=f=80", "afftdn=nf=-25"];
  if (Math.abs(gains.low) >= 0.5) parts.push(`equalizer=f=200:t=q:w=1:g=${gains.low}`);
  if (Math.abs(gains.high) >= 0.5) parts.push(`treble=g=${gains.high}:f=3500:t=q:w=0.7`);
  parts.push(
    "acompressor=threshold=-21dB:ratio=2.5:attack=8:release=150:makeup=1.5",
    "deesser=i=0.4",
    "loudnorm=I=-14:TP=-1.5:LRA=9"
  );
  return parts.join(",");
}

async function bandLevel(file: string, filter: string): Promise<number> {
  const { stderr } = await run(ffmpegPath, ["-hide_banner", "-nostdin", "-nostats", "-i", file, "-vn", "-af", `${filter},volumedetect`, "-f", "null", "-"]);
  const m = stderr.match(/mean_volume:\s*(-?[\d.]+|-inf) dB/);
  return m && m[1] !== "-inf" ? Number(m[1]) : Number.NaN;
}

export async function measureVoiceBands(file: string): Promise<VoiceBands> {
  const [low, mid, high] = await Promise.all([
    bandLevel(file, "lowpass=f=250"),
    bandLevel(file, "highpass=f=500,lowpass=f=2000"),
    bandLevel(file, "highpass=f=3500"),
  ]);
  return { low, mid, high };
}

/** Trata um arquivo (vídeo ou áudio) e grava o resultado em `outAbs` */
export async function enhanceFile(input: string, outAbs: string): Promise<void> {
  const gains = voiceEqGains(await measureVoiceBands(input));
  console.log(`[enhance] ${path.basename(outAbs)}: grave ${gains.low} dB, agudo ${gains.high} dB`);
  await runOrThrow(ffmpegPath, ["-y", "-nostdin", "-i", input, "-vn", "-af", enhanceFilter(gains), "-c:a", "aac", "-b:a", "192k", outAbs]);
}

/**
 * Trata o áudio de cada fonte (redução de ruído, equalização medida da voz,
 * compressão e loudness de fala). Gera um arquivo por fonte e grava o caminho
 * em source.enhancedAudio; o render usa quando audio.useEnhanced está ligado.
 * Fonte com áudio mono ganha também o mono tratado.
 */
export async function enhanceAudio(recipe: Recipe): Promise<Recipe> {
  const dir = projectDir(recipe.projectId);
  const sources = [];
  for (const source of recipe.sources) {
    const input = fromRecipePath(source.file);
    const outAbs = path.join(dir, `enhanced-${source.id}.m4a`);
    await enhanceFile(input, outAbs);
    let mono = source.mono;
    if (mono?.file) {
      const monoAbs = path.join(dir, `mono-enhanced-${source.id}.m4a`);
      await enhanceFile(fromRecipePath(mono.file), monoAbs);
      mono = { ...mono, enhanced: toRecipePath(monoAbs) };
    }
    sources.push({ ...source, enhancedAudio: toRecipePath(outAbs), mono });
  }
  return {
    ...recipe,
    sources,
    audio: { ...recipe.audio, useEnhanced: true },
  };
}
