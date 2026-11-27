import { MIN_AUDIO_CLIP_SECONDS } from "./audioClips";
import { motionOutputStart, retimeMotion } from "./motions";
import type { Recipe } from "./schema";
import { outputDuration, segmentDuration } from "./time";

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
 * Arrasto em grupo: tudo o que está selecionado anda junto.
 *
 * Com trechos de vídeo na seleção, eles mudam de lugar na sequência como um
 * bloco (entra onde o meio do bloco passa do meio do vizinho, como no arrasto
 * de um trecho só) e o resto acompanha o deslocamento real do bloco: legenda
 * e motions ancorados nesses trechos vão grudados (vivem no tempo do bruto);
 * overlays, textos, áudio e motions de outros trechos selecionados andam a
 * mesma distância no vídeo final.
 *
 * Sem trechos, o grupo anda livre no tempo final — motions (a âncora no bruto
 * segue o novo lugar), overlays/textos e áudio — e para inteiro na primeira
 * borda (0 ou fim do vídeo) que algum item alcançaria. Legenda sozinha não
 * anda: ela é presa à fala do trecho.
 */
export function moveTimelineItems(recipe: Recipe, s: TimelineSelection, deltaSec: number): Recipe {
  if (s.segments.length > 0 && recipe.timeline.segments.some((x) => s.segments.includes(x.id))) {
    return moveWithSegments(recipe, s, deltaSec);
  }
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

/** Grupo com trechos de vídeo: reordena o bloco e leva o resto junto (ver moveTimelineItems) */
function moveWithSegments(recipe: Recipe, s: TimelineSelection, deltaSec: number): Recipe {
  const segs = recipe.timeline.segments;
  const segIds = new Set(s.segments);
  const block = segs.filter((x) => segIds.has(x.id));
  const others = segs.filter((x) => !segIds.has(x.id));
  if (others.length === 0) return recipe; // o vídeo inteiro: não tem para onde ir
  const starts: number[] = [];
  let acc = 0;
  for (const x of segs) {
    starts.push(acc);
    acc += segmentDuration(x);
  }
  const total = acc;
  const firstIdx = segs.findIndex((x) => segIds.has(x.id));
  const origStart = starts[firstIdx];
  const blockDur = block.reduce((a, x) => a + segmentDuration(x), 0);
  const center = origStart + deltaSec + blockDur / 2;
  let idx = 0;
  let newStart = 0;
  for (const o of others) {
    const d = segmentDuration(o);
    if (center <= newStart + d / 2) break;
    idx++;
    newStart += d;
  }
  // ainda no lugar de origem: nada muda (trechos separados só se juntam quando o bloco anda)
  if (idx === segs.slice(0, firstIdx).filter((x) => !segIds.has(x.id)).length) return recipe;
  const next = [...others];
  next.splice(idx, 0, ...block);
  const disp = newStart - origStart;

  const overlayIds = new Set(s.overlays);
  const audioIds = new Set(s.audio);
  const clampStart = (start: number, dur: number) => r2(Math.min(Math.max(start, 0), Math.max(total - dur, 0)));
  let out: Recipe = {
    ...recipe,
    timeline: { ...recipe.timeline, segments: next },
    overlays: recipe.overlays.map((o) => {
      if (!overlayIds.has(o.id)) return o;
      if (o.end === null) return { ...o, start: clampStart(o.start + disp, MIN_ITEM_SECONDS) };
      const start = clampStart(o.start + disp, o.end - o.start);
      return { ...o, start, end: r2(start + (o.end - o.start)) };
    }),
    audioClips: recipe.audioClips.map((c) =>
      audioIds.has(c.id) ? { ...c, start: clampStart(c.start + disp, MIN_AUDIO_CLIP_SECONDS) } : c
    ),
  };
  // motion selecionado de um trecho que ficou: anda a mesma distância (os dos trechos movidos já foram junto)
  for (const m of recipe.motions) {
    if (!s.motions.includes(m.id) || m.status === "rejected") continue;
    const before = motionOutputStart(segs, m);
    if (before === null) continue;
    const at = starts.findIndex((st, i) => before >= st - 1e-9 && before < st + segmentDuration(segs[i]));
    if (at >= 0 && segIds.has(segs[at].id)) continue;
    out = retimeMotion(out, m.id, Math.min(Math.max(before + disp, 0), total), m.durationSeconds);
  }
  return out;
}
