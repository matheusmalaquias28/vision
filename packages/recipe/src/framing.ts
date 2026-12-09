import { z } from "zod";
import type { Overlay, Recipe } from "./schema";
import { outputDuration } from "./time";

/**
 * Enquadramento de um vídeo/imagem dentro da área que ele ocupa (tela cheia,
 * metade do split, janela do PiP): que parte aparece quando a mídia é cortada
 * para caber (object-fit cover) e quanto aproxima. Vale para clipe adicionado
 * (overlay) e para o vídeo principal (por fonte).
 */
export const FramingSchema = z.object({
  /** 0 = mostra a borda esquerda · 50 = centro · 100 = a direita */
  x: z.number().min(0).max(100).default(50),
  /** 0 = mostra o topo · 50 = centro · 100 = a base (subir/descer o vídeo) */
  y: z.number().min(0).max(100).default(50),
  /** Aproximação dentro da área (1 = sem zoom) */
  zoom: z.number().min(1).max(3).default(1),
  /** Espelha na horizontal (esquerda ↔ direita). Ausente = original */
  mirror: z.boolean().optional(),
});

export type Framing = z.infer<typeof FramingSchema>;

export const NEUTRAL_FRAMING: Framing = { x: 50, y: 50, zoom: 1 };

export function isNeutralFraming(f: Framing | null | undefined): boolean {
  return !f || (!f.mirror && Math.abs(f.x - 50) < 0.05 && Math.abs(f.y - 50) < 0.05 && Math.abs(f.zoom - 1) < 0.005);
}

/** Enquadramento efetivo de um trecho: o próprio, senão o da fonte */
export function segmentFraming(
  segment: { framing?: Framing | null },
  source: { framing: Framing | null } | undefined
): Framing | null {
  return segment.framing ?? source?.framing ?? null;
}

/**
 * Estilo CSS do enquadramento para mídia com object-fit cover.
 * Espelhado: a imagem inteira vira de lado e "esquerda/direita" continua
 * valendo para o que se vê (0% = borda esquerda da imagem espelhada).
 */
export function framingStyle(f: Framing | null | undefined): {
  objectPosition: string;
  transform?: string;
  transformOrigin: string;
} {
  const g = f ?? NEUTRAL_FRAMING;
  const zoom = g.zoom > 1.0005 ? `scale(${g.zoom})` : "";
  if (!g.mirror) {
    const at = `${g.x}% ${g.y}%`;
    return { objectPosition: at, transform: zoom || undefined, transformOrigin: at };
  }
  // enquadra o lado oposto da fonte e vira pelo centro da caixa (com a
  // origem em x%, o translate desfaz o deslocamento da virada)
  const x = 100 - g.x;
  const at = `${x}% ${g.y}%`;
  const shift = 100 - 2 * x;
  const flip = `${Math.abs(shift) > 0.0005 ? `translateX(${shift}%) ` : ""}scaleX(-1)`;
  return { objectPosition: at, transform: zoom ? `${flip} ${zoom}` : flip, transformOrigin: at };
}

/** Só a virada, para mídia que não é cortada (sticker, contain) */
export function mirrorStyle(f: Framing | null | undefined): { transform?: string } {
  return f?.mirror ? { transform: "scaleX(-1)" } : {};
}

export const SPLIT_LAYOUTS = ["split-bottom", "split-top"] as const;

export function isSplitLayout(layout: Overlay["layout"]): boolean {
  return (SPLIT_LAYOUTS as readonly string[]).includes(layout);
}

/**
 * Split ativo no instante `t` do vídeo final. Durante ele o vídeo principal
 * ocupa só a outra metade (e o enquadramento dele escolhe o que aparece).
 * O último da lista vence se houver dois.
 */
export function activeSplitAt(recipe: Recipe, t: number): { overlay: Overlay; mainHalf: "top" | "bottom" } | null {
  const total = outputDuration(recipe.timeline.segments);
  let hit: Overlay | null = null;
  for (const o of recipe.overlays) {
    if (o.kind === "title" || !isSplitLayout(o.layout)) continue;
    // dois splits ao mesmo tempo (linhas diferentes): vale o da linha de cima
    if (t >= o.start && t < (o.end ?? total) && (!hit || (o.track ?? 0) >= (hit.track ?? 0))) hit = o;
  }
  if (!hit) return null;
  return { overlay: hit, mainHalf: hit.layout === "split-top" ? "bottom" : "top" };
}
