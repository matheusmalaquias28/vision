import { audioClipEnd } from "./audioClips";
import { captionBlockLimit, regroupBlocks } from "./captions";
import type { AudioClip, CaptionStyle, Recipe, VisualLayer } from "./schema";
import { outputDuration } from "./time";

/**
 * "Aplicar nos outros vídeos da demanda": o visual de um vídeo (legenda,
 * ordem das camadas, música, volumes, cor dos motions) levado para os
 * irmãos, que têm brutos e falas diferentes. Nada que depende da fala
 * (cortes, motions, legendas em si) vai junto.
 */
export const LOOK_PARTS = ["captions", "layers", "music", "volumes", "motionStyle"] as const;
export type LookPart = (typeof LOOK_PARTS)[number];

export const LOOK_PART_LABEL: Record<LookPart, string> = {
  captions: "Legenda (fonte, tamanho, cores, posição, animação, quebra)",
  layers: "Ordem das camadas",
  music: "Música (troca a trilha do outro vídeo)",
  volumes: "Volumes (fala e efeitos sonoros)",
  motionStyle: "Cor e som dos motions",
};

export interface ProjectLook {
  captionStyle: CaptionStyle;
  layerOrder: VisualLayer[];
  motionStyle: Recipe["motionStyle"];
  /** Trilhas aceitas (tempo do vídeo final) */
  music: AudioClip[];
  originalVolume: number;
  /** Volume mais comum entre os efeitos sonoros; null = vídeo sem efeitos */
  sfxVolume: number | null;
}

/** Valor que mais aparece (empate: o primeiro) */
function mostCommon(values: number[]): number | null {
  const count = new Map<number, number>();
  for (const v of values) count.set(v, (count.get(v) ?? 0) + 1);
  let best: number | null = null;
  for (const [v, n] of count) if (best === null || n > (count.get(best) ?? 0)) best = v;
  return best;
}

export function takeProjectLook(recipe: Recipe): ProjectLook {
  return {
    captionStyle: recipe.captions.style,
    layerOrder: recipe.layerOrder,
    motionStyle: recipe.motionStyle,
    music: recipe.audioClips.filter((c) => c.kind === "music" && c.status === "accepted"),
    originalVolume: recipe.audio.originalVolume,
    sfxVolume: mostCommon(recipe.audioClips.filter((c) => c.kind === "sfx").map((c) => c.volume)),
  };
}

const r2 = (v: number) => Math.round(v * 100) / 100;

/** Aplica as partes escolhidas do visual em outro vídeo */
export function applyProjectLook(target: Recipe, look: ProjectLook, parts: readonly LookPart[]): Recipe {
  let out = target;
  const has = (p: LookPart) => parts.includes(p);

  if (has("captions")) {
    const before = out.captions.style;
    const style = look.captionStyle;
    // quebra diferente: os blocos do outro vídeo são refeitos com a regra nova
    const regroup =
      out.captions.blocks.length > 0 &&
      (captionBlockLimit(before) !== captionBlockLimit(style) || (before.blockBy ?? "words") !== (style.blockBy ?? "words"));
    out = {
      ...out,
      captions: {
        style,
        blocks: regroup
          ? regroupBlocks(out.captions.blocks, captionBlockLimit(style), undefined, out.timeline)
          : out.captions.blocks,
      },
    };
  }

  if (has("layers")) out = { ...out, layerOrder: [...look.layerOrder] };

  if (has("motionStyle")) out = { ...out, motionStyle: { ...look.motionStyle } };

  if (has("music")) {
    // a trilha do outro vídeo sai (inclusive sugestão da IA); a nova cabe na duração dele
    const total = outputDuration(out.timeline.segments);
    const stamp = Date.now().toString(36);
    const music: AudioClip[] = [];
    look.music.forEach((c, i) => {
      if (c.start >= total - 0.5) return;
      const end = Math.min(audioClipEnd(c), total);
      const duration = r2(end - c.start);
      if (duration <= 0.1) return;
      music.push({
        ...c,
        id: `aud_${stamp}_m${i + 1}`,
        duration,
        fadeOutSeconds: Math.min(c.fadeOutSeconds, duration),
        fadeInSeconds: Math.min(c.fadeInSeconds, duration),
      });
    });
    out = { ...out, audioClips: [...out.audioClips.filter((c) => c.kind !== "music"), ...music] };
  }

  if (has("volumes")) {
    out = {
      ...out,
      audio: { ...out.audio, originalVolume: look.originalVolume },
      audioClips:
        look.sfxVolume === null
          ? out.audioClips
          : out.audioClips.map((c) => (c.kind === "sfx" ? { ...c, volume: look.sfxVolume! } : c)),
    };
  }
  return out;
}

/**
 * Arquivos de OUTRO projeto que a receita usa (`media/projects/<outro>/…`):
 * música/imagem enviada lá. O servidor copia para o projeto e troca o caminho
 * (`replaceFilePaths`), senão apagar o outro projeto quebraria este.
 */
export function foreignProjectFiles(value: unknown, projectId: string): string[] {
  const found = new Set<string>();
  const own = `media/projects/${projectId}/`;
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      if (v.startsWith("media/projects/") && !v.startsWith(own) && !v.includes("..")) found.add(v);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(value);
  return [...found];
}

/** Troca caminhos de arquivo em qualquer lugar do valor (cópia profunda) */
export function replaceFilePaths<T>(value: T, map: Record<string, string>): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return map[v] ?? v;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}
