import { NEUTRAL_GRADE, segmentColor, type ColorGrade } from "./color";
import { NEUTRAL_FRAMING, segmentFraming, type Framing } from "./framing";
import type { ElementAnim, Recipe } from "./schema";

/**
 * Ajustes de um take (trecho de vídeo) que passam para outro: enquadramento/
 * escala, cor, volume e entrada/saída. Guarda o que VALE no trecho (o dele ou
 * o herdado do vídeo bruto), então colar num take de outro vídeo — ou de outro
 * projeto — deixa os dois iguais. O som desligado (áudio extraído) não passa:
 * é do arquivo, não do visual.
 */
export interface TakeSettings {
  framing: Framing | null;
  color: ColorGrade | null;
  volume: number | null;
  enter: ElementAnim | null;
  exit: ElementAnim | null;
}

export function copyTakeSettings(recipe: Recipe, segmentId: string): TakeSettings | null {
  const seg = recipe.timeline.segments.find((s) => s.id === segmentId);
  if (!seg) return null;
  const source = recipe.sources.find((s) => s.id === seg.sourceId);
  return {
    framing: segmentFraming(seg, source),
    color: segmentColor(seg, source),
    volume: seg.volume ?? null,
    enter: seg.enter ?? null,
    exit: seg.exit ?? null,
  };
}

/**
 * Cola nos trechos `segmentIds`. Cada um fica com os ajustes como próprios do
 * trecho: os outros pedaços do mesmo vídeo não mudam. "Original" copiado sobre
 * um vídeo que tem ajuste vira o neutro explícito (senão herdaria o do vídeo).
 */
export function pasteTakeSettings(recipe: Recipe, segmentIds: string[], settings: TakeSettings): Recipe {
  const ids = new Set(segmentIds);
  if (ids.size === 0) return recipe;
  const sources = new Map(recipe.sources.map((s) => [s.id, s]));
  return {
    ...recipe,
    timeline: {
      ...recipe.timeline,
      segments: recipe.timeline.segments.map((s) => {
        if (!ids.has(s.id)) return s;
        const source = sources.get(s.sourceId);
        return {
          ...s,
          framing: settings.framing ?? (source?.framing ? NEUTRAL_FRAMING : null),
          color: settings.color ?? (source?.color ? NEUTRAL_GRADE : null),
          volume: settings.volume,
          enter: settings.enter,
          exit: settings.exit,
        };
      }),
    },
  };
}

/** Confere o formato (a cópia vem do localStorage, pode ser de uma versão antiga) */
export function isTakeSettings(v: unknown): v is TakeSettings {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return ["framing", "color", "volume", "enter", "exit"].every((k) => k in o);
}
