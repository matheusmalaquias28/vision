import type { Recipe, Source } from "./schema";

/**
 * Áudio mono (vídeo que chega com o som saindo de um lado só): o servidor gera
 * por vídeo bruto um arquivo com a mesma fala nos dois lados (`source.mono`) e
 * `audio.useMono` escolhe qual toca. Desligar só volta a flag: nada é refeito.
 */

/** De onde sai a fala do áudio mono */
export const MONO_FROM_LABEL: Record<NonNullable<Source["mono"]>["from"], string> = {
  left: "som só do lado esquerdo, copiado para os dois",
  right: "som só do lado direito, copiado para os dois",
  both: "som dos dois lados, juntado",
  none: "vídeo sem som",
};

/** Arquivo de áudio que toca no lugar do som do próprio vídeo (null = o do vídeo) */
export function sourceAudioFile(source: Source, audio: Pick<Recipe["audio"], "useEnhanced" | "useMono">): string | null {
  const mono = audio.useMono ? source.mono : null;
  if (audio.useEnhanced && source.enhancedAudio !== null) return mono?.enhanced ?? source.enhancedAudio;
  return mono?.file ?? null;
}

/** Vídeos usados no projeto que ainda não têm o áudio mono (ex.: clipe inserido depois) */
export function sourcesWithoutMono(recipe: Recipe): Source[] {
  return recipe.sources.filter((s) => s.mono === null);
}
