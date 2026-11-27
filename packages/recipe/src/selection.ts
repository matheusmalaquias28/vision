import { MIN_AUDIO_CLIP_SECONDS } from "./audioClips";
import { motionOutputStart, retimeMotion } from "./motions";
import type { Recipe } from "./schema";
import { outputDuration } from "./time";

/**
 * Vários itens selecionados de uma vez na timeline (retângulo ou
 * Shift/Ctrl+clique), por tipo. Chave de cada item: "<tipo>:<id>", a mesma
 * do atributo `data-sel` dos blocos da timeline.
 */
export interface TimelineSelection {
  captions: string[];
  motions: string[];
  overlays: string[];
  /** Trechos do vídeo (a trilha de áudio do vídeo é o mesmo trecho) */
  segments: string[];
  /** Música e efeitos */
  audio: string[];
}

const KEY_TO_FIELD: Record<string, keyof TimelineSelection> = {
  caption: "captions",
  motion: "motions",
  overlay: "overlays",
  segment: "segments",
  audio: "audio",
};

export const EMPTY_SELECTION: TimelineSelection = { captions: [], motions: [], overlays: [], segments: [], audio: [] };

export function selectionCount(s: TimelineSelection | null): number {
  return s ? s.captions.length + s.motions.length + s.overlays.length + s.segments.length + s.audio.length : 0;
}

export function selectionHas(s: TimelineSelection | null, key: string): boolean {
  if (!s) return false;
  const i = key.indexOf(":");
  const field = KEY_TO_FIELD[key.slice(0, i)];
  return !!field && s[field].includes(key.slice(i + 1));
}

/** Chaves "tipo:id" → seleção (sem repetir; trecho aparece em duas trilhas) */
export function selectionFromKeys(keys: string[]): TimelineSelection {
  const out: TimelineSelection = { captions: [], motions: [], overlays: [], segments: [], audio: [] };
  for (const key of keys) {
    const i = key.indexOf(":");
    const field = KEY_TO_FIELD[key.slice(0, i)];
    const id = key.slice(i + 1);
    if (field && id && !out[field].includes(id)) out[field].push(id);
  }
  return out;
}

export function selectionKeys(s: TimelineSelection | null): string[] {
  if (!s) return [];
  return (Object.entries(KEY_TO_FIELD) as [string, keyof TimelineSelection][]).flatMap(([k, f]) => s[f].map((id) => `${k}:${id}`));
}

/** Shift/Ctrl+clique: põe ou tira um item */
export function toggleInSelection(s: TimelineSelection | null, key: string): TimelineSelection {
  const keys = selectionKeys(s);
  return selectionFromKeys(keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key]);
}

/** Junta duas seleções (Shift+retângulo soma ao que já estava) */
export function mergeSelections(a: TimelineSelection | null, b: TimelineSelection): TimelineSelection {
  return selectionFromKeys([...selectionKeys(a), ...selectionKeys(b)]);
}

/**
 * Apaga tudo o que está selecionado numa mudança só (um Ctrl+Z desfaz tudo).
 * O vídeo precisa de ao menos um trecho: se todos os trechos estiverem na
 * seleção, os trechos ficam e o resto é apagado (`keptAllSegments`).
 */
export function deleteTimelineItems(recipe: Recipe, s: TimelineSelection): { recipe: Recipe; keptAllSegments: boolean } {
  const drop = (ids: string[]) => new Set(ids);
  const seg = drop(s.segments);
  const segments = recipe.timeline.segments.filter((x) => !seg.has(x.id));
  const keptAllSegments = segments.length === 0 && recipe.timeline.segments.length > 0;
  const cap = drop(s.captions);
  const mo = drop(s.motions);
  const ov = drop(s.overlays);
  const au = drop(s.audio);
  return {
    recipe: {
      ...recipe,
      timeline: keptAllSegments ? recipe.timeline : { ...recipe.timeline, segments },
      captions: { ...recipe.captions, blocks: recipe.captions.blocks.filter((b) => !cap.has(b.id)) },
      motions: recipe.motions.filter((m) => !mo.has(m.id)),
      overlays: recipe.overlays.filter((o) => !ov.has(o.id)),
      audioClips: recipe.audioClips.filter((c) => !au.has(c.id)),
    },
    keptAllSegments,
  };
}

const r2 = (v: number) => Math.round(v * 100) / 100;

/**
 * Arrasto em grupo: desloca no tempo do vídeo final tudo o que está
 * selecionado e pode andar sozinho — motions (a âncora no bruto segue o novo
 * lugar, como no arrasto de um só), overlays/textos e clipes de áudio. Trechos
 * de vídeo (a ordem da sequência) e blocos de legenda (presos à fala) ficam.
 * O grupo anda inteiro: o deslocamento para na primeira borda (0 ou fim do
 * vídeo) que algum item alcançaria, mantendo as distâncias entre eles.
 */
export function moveTimelineItems(recipe: Recipe, s: TimelineSelection, deltaSec: number): Recipe {
  const segments = recipe.timeline.segments;
  const total = outputDuration(segments);
  const motionIds = new Set(s.motions);
  const overlayIds = new Set(s.overlays);
  const audioIds = new Set(s.audio);
  let lo = -Infinity;
  let hi = Infinity;
  const bound = (start: number, maxStart: number) => {
    lo = Math.max(lo, -start);
    hi = Math.min(hi, maxStart - start);
  };
  const motionStarts = new Map<string, number>();
  for (const m of recipe.motions) {
    if (!motionIds.has(m.id) || m.status === "rejected") continue;
    const start = motionOutputStart(segments, m);
    if (start === null) continue;
    motionStarts.set(m.id, start);
    bound(start, Math.max(total - m.durationSeconds, 0));
  }
  for (const o of recipe.overlays) {
    if (!overlayIds.has(o.id)) continue;
    bound(o.start, o.end === null ? total - MIN_ITEM_SECONDS : total - (o.end - o.start));
  }
  for (const c of recipe.audioClips) {
    if (audioIds.has(c.id)) bound(c.start, total - MIN_AUDIO_CLIP_SECONDS);
  }
  if (lo === -Infinity) return recipe; // nada que ande no tempo
  // item que já passava da borda não trava o grupo no sentido contrário
  const d = r2(Math.min(Math.max(deltaSec, Math.min(lo, 0)), Math.max(hi, 0)));
  if (d === 0) return recipe;
  let out: Recipe = {
    ...recipe,
    overlays: recipe.overlays.map((o) =>
      overlayIds.has(o.id) ? { ...o, start: r2(Math.max(0, o.start + d)), end: o.end === null ? null : r2(o.end + d) } : o
    ),
    audioClips: recipe.audioClips.map((c) => (audioIds.has(c.id) ? { ...c, start: r2(Math.max(0, c.start + d)) } : c)),
  };
  for (const [id, start] of motionStarts) {
    const m = out.motions.find((x) => x.id === id)!;
    out = retimeMotion(out, id, start + d, m.durationSeconds);
  }
  return out;
}

/** Duração mínima de um overlay que vai até o fim do vídeo */
const MIN_ITEM_SECONDS = 0.1;
