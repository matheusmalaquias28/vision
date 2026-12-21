import fs from "node:fs";
import path from "node:path";
import type { Recipe, Source } from "@vision/recipe";
import { fromRecipePath, projectDir, toRecipePath } from "../paths";
import { enhanceFile } from "./enhance";
import { ffmpegPath, ffprobePath, run, runOrThrow } from "./ffbin";

/** Volume médio (dB) de cada lado e da soma dos dois */
export interface SideLevels {
  left: number;
  right: number;
  mid: number;
}

/** Diferença entre os lados que já é "som de um lado só" (dB) */
const ONE_SIDE_DB = 10;
/** Queda da soma em relação ao lado mais forte: som fraco num lado ou lados que se cancelam (dB) */
const MID_LOSS_DB = 5;

/**
 * De qual lado tirar a fala. Som de um lado só: usa esse lado inteiro (a média
 * dos dois sairia 6 dB mais baixa). Lados em fase invertida se cancelam na
 * média: também usa um só. Som normal nos dois: média.
 */
export function pickMonoSide(l: SideLevels): "left" | "right" | "both" {
  const loud = l.left >= l.right ? "left" : "right";
  const [hi, lo] = loud === "left" ? [l.left, l.right] : [l.right, l.left];
  if (!Number.isFinite(hi)) return "both"; // silêncio total (ou medida que falhou)
  return hi - lo >= ONE_SIDE_DB || hi - l.mid >= MID_LOSS_DB ? loud : "both";
}

/** Mesma fala nos dois lados */
export function monoFilter(side: "left" | "right" | "both"): string {
  const mix = side === "left" ? "c0" : side === "right" ? "c1" : "0.5*c0+0.5*c1";
  // first_pts=0: trilha que começa depois do vídeo continua sincronizada
  return `aformat=channel_layouts=stereo,pan=stereo|c0=${mix}|c1=${mix},aresample=async=1:first_pts=0`;
}

export async function measureSides(file: string): Promise<SideLevels> {
  const { stderr } = await run(ffmpegPath, [
    "-hide_banner", "-nostdin", "-nostats", "-i", file, "-map", "0:a:0", "-vn",
    "-af", "aformat=channel_layouts=stereo,pan=2.1|c0=c0|c1=c1|c2=0.5*c0+0.5*c1,astats=measure_perchannel=RMS_level:measure_overall=none",
    "-f", "null", "-",
  ]);
  const db = [...stderr.matchAll(/RMS level dB:\s*(-?[\d.]+|-inf|nan)/g)].map((m) => (/\d/.test(m[1]) ? Number(m[1]) : -Infinity));
  return { left: db[0] ?? -Infinity, right: db[1] ?? -Infinity, mid: db[2] ?? -Infinity };
}

async function hasAudio(file: string): Promise<boolean> {
  const { stdout } = await runOrThrow(ffprobePath, ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", file]);
  return stdout.trim() !== "";
}

async function monoFor(projectId: string, source: Source): Promise<NonNullable<Source["mono"]>> {
  const dir = projectDir(projectId);
  const input = fromRecipePath(source.file);
  let mono = source.mono;
  if (!mono || (mono.file && !fs.existsSync(fromRecipePath(mono.file)))) {
    if (!(await hasAudio(input))) return { file: null, enhanced: null, from: "none" };
    const levels = await measureSides(input);
    const from = pickMonoSide(levels);
    const out = path.join(dir, `mono-${source.id}.m4a`);
    const tmp = `${out}.part.m4a`;
    await runOrThrow(ffmpegPath, ["-y", "-nostdin", "-i", input, "-map", "0:a:0", "-vn", "-af", monoFilter(from), "-c:a", "aac", "-b:a", "192k", tmp]);
    fs.renameSync(tmp, out);
    console.log(`[mono] ${source.id}: esquerdo ${levels.left} dB, direito ${levels.right} dB → ${from}`);
    mono = { file: toRecipePath(out), enhanced: null, from };
  }
  // áudio já tratado: o tratamento é refeito sobre o mono (o volume é medido com a fala nos dois lados)
  if (mono.file && source.enhancedAudio && !mono.enhanced) {
    const out = path.join(dir, `mono-enhanced-${source.id}.m4a`);
    await enhanceFile(fromRecipePath(mono.file), out);
    mono = { ...mono, enhanced: toRecipePath(out) };
  }
  return mono;
}

/** Gera o áudio mono de cada vídeo que ainda não tem e liga `audio.useMono` */
export async function monoAudio(recipe: Recipe): Promise<Recipe> {
  const sources: Source[] = [];
  for (const source of recipe.sources) sources.push({ ...source, mono: await monoFor(recipe.projectId, source) });
  return { ...recipe, sources, audio: { ...recipe.audio, useMono: true } };
}
