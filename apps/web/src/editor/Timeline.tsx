import {
  audioClipEnd,
  captionBlockOutputRange,
  isVideoEffect,
  keptCaptionWords,
  MIN_AUDIO_CLIP_SECONDS,
  MOTION_LABEL,
  MOTION_REGISTRY,
  motionSummary,
  packRows,
  outputDuration,
  segmentDuration,
  placeMotions,
  retimeMotion,
  dropTarget,
  edgeLimits,
  overlayMediaStartForTrim,
  laneSpansFor,
  libraryDropTarget,
  mediaKindOf,
  mergeSelections,
  moveTimelineItems,
  applyCutSuggestions,
  selectionCount,
  selectionFromKeys,
  selectionHas,
  selectionKeys,
  toggleInSelection,
  type DropTarget,
  type TimelineSelection,
  type TrackId,
  sourceToOutput,
  outputToSource,
  splitAudioClip,
  lineToVolume,
  volumeToLine,
  splitItemAt,
  splitSegmentAt,
  type Asset,
  type AudioClip,
  type Motion,
  type MotionLayer,
  type Overlay,
  type Recipe,
  type Segment,
  type VisualLayer,
  OVERLAY_MAX_TRACK,
} from "@vision/recipe";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Kbd, useDismiss } from "../ui/controls";
import {
  getFileWaveform,
  type FileWaveform,
  type FilmstripData,
  type ProjectFilmstrips,
  type ProjectWaveforms,
  type WaveformData,
} from "../api";
import { Icon } from "./Icon";
import { readTakeSettings } from "./takeClipboard";
import { ASSET_DRAG_TYPE, ASSET_KIND_PREFIX } from "./LibraryPanel";

const MIN_SEGMENT = 0.1;
const HEAD_W = 148;
const MAX_ZOOM = 30;
/** Maior canvas de waveform desenhado; acima disso o CSS estica */
const MAX_WAVE_PX = 8000;

/** Maior canvas de filmstrip; acima disso os frames ficam esticados */
const MAX_FILM_PX = 16000;

const ROW = { ruler: 26, video: 64, effect: 30, clipAudio: 40, caption: 30, motion: 30, overlay: 30, music: 40, sfx: 34, voice: 40 };

/** Distância (px) em que bordas arrastadas grudam no playhead e em outras bordas */
const SNAP_PX = 6;

export type TimelineTool = "select" | "blade";

/** Ações do menu do botão direito (o editor executa; ver timelineAction) */
export type TimelineItemAction =
  | "cut"
  | "copy"
  | "paste"
  | "duplicate"
  | "split"
  | "delete"
  | "accept"
  | "reject"
  | "extractAudio"
  | "copySettings"
  | "pasteSettings";

/** Menu aberto: item clicado ("tipo:id", null = espaço vazio) e o instante sob o cursor */
interface ContextMenuState {
  x: number;
  y: number;
  key: string | null;
  at: number;
}

const LAYER_ROW: Record<VisualLayer, number> = {
  video: ROW.video,
  captions: ROW.caption,
  motions: ROW.motion,
  overlays: ROW.overlay,
};

/** Sub-linhas da trilha de motions, de cima para baixo */
const MOTION_LAYER_ORDER: MotionLayer[] = ["camera", "text", "element", "fullscreen"];
const LAYER_LABEL: Record<MotionLayer, string> = {
  camera: "câmera",
  text: "texto",
  element: "elemento",
  fullscreen: "tela cheia",
};

/** Rampa de entrada/saída ou de fade no começo/fim do bloco: o que a edição aplica fica à vista */
const Ramps: React.FC<{ inSec: number; outSec: number; pxPerSec: number }> = ({ inSec, outSec, pxPerSec }) => (
  <>
    {inSec > 0 && <span className="ramp ramp-in" style={{ width: inSec * pxPerSec }} />}
    {outSec > 0 && <span className="ramp ramp-out" style={{ width: outSec * pxPerSec }} />}
  </>
);

/**
 * Linha de volume sobre o clipe de áudio: arrastar para cima/baixo muda o
 * volume (escala em dB, `volumeToLine`), Shift = ajuste fino, duplo clique
 * volta a 100%. Na lâmina ela some (o clique corta o clipe).
 */
const VolumeLine: React.FC<{
  volume: number;
  disabled?: boolean;
  onStart: () => void;
  onChange: (volume: number) => void;
}> = ({ volume, disabled, onStart, onChange }) => {
  const [dragging, setDragging] = useState(false);
  if (disabled) return null;
  const line = volumeToLine(volume);
  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    onStart();
    const height = e.currentTarget.parentElement?.getBoundingClientRect().height ?? 30;
    const startY = e.clientY;
    const startLine = line;
    setDragging(true);
    const onMove = (ev: PointerEvent) => {
      const dy = (ev.clientY - startY) * (ev.shiftKey ? 0.25 : 1);
      onChange(lineToVolume(startLine - dy / height));
    };
    const onUp = () => {
      setDragging(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };
  const pct = Math.round(volume * 100);
  return (
    <div
      className={`vol-line ${dragging ? "dragging" : ""} ${volume === 0 ? "silent" : ""}`}
      style={{ top: `${(1 - line) * 100}%` }}
      title={`Volume ${pct}% · arraste para cima/baixo (Shift = fino) · duplo clique = 100%`}
      onPointerDown={down}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onStart();
        onChange(1);
      }}
    >
      <span className={`vol-label ${line > 0.6 ? "below" : ""}`}>{volume === 0 ? "mudo" : `${pct}%`}</span>
    </div>
  );
};

function fileName(file: string): string {
  return file.split("/").pop() ?? file;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/** Posição de um bloco de legenda no vídeo final (null = trecho cortado) */
function blockOutputStart(
  segments: Segment[],
  sourceId: string | null,
  start: number
): number | null {
  return sourceId === null ? start : sourceToOutput(segments, sourceId, start);
}

function fmtRuler(sec: number, step: number): string {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  const ss = step < 1 ? s.toFixed(1).padStart(4, "0") : String(Math.round(s)).padStart(2, "0");
  return `${m}:${ss}`;
}

/** Intervalo entre marcas maiores: o menor que deixa ≥ 64px entre rótulos */
function rulerStep(pxPerSec: number): { major: number; minor: number } {
  const steps: [number, number][] = [
    [0.5, 5],
    [1, 4],
    [2, 4],
    [5, 5],
    [10, 5],
    [15, 3],
    [30, 6],
    [60, 6],
  ];
  for (const [major, div] of steps) {
    if (major * pxPerSec >= 64) return { major, minor: major / div };
  }
  return { major: 120, minor: 20 };
}

const WaveCanvas: React.FC<{
  waveform: WaveformData;
  sourceStart: number;
  sourceEnd: number;
  width: number;
  height: number;
  /** Depois do fim do arquivo, volta para sourceStart (clipe em loop) */
  loop?: boolean;
  color?: string;
}> = ({ waveform, sourceStart, sourceEnd, width, height, loop = false, color = "oklch(0.86 0.05 250 / 0.55)" }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const w = clamp(Math.floor(width), 1, MAX_WAVE_PX);
    canvas.width = w;
    canvas.height = height;
    ctx.clearRect(0, 0, w, height);
    ctx.fillStyle = color;
    // normaliza pelo pico máximo do clipe (o mais alto ocupa a altura toda)
    let maxPeak = 0.01;
    for (const p of waveform.peaks) if (p > maxPeak) maxPeak = p;
    const gain = Math.min(1 / maxPeak, 25);
    const firstBin = sourceStart * waveform.binsPerSecond;
    const binSpan = (sourceEnd - sourceStart) * waveform.binsPerSecond;
    const loopLen = waveform.peaks.length - firstBin;
    const mid = height / 2;
    for (let x = 0; x < w; x++) {
      let bin = Math.floor(firstBin + (x / w) * binSpan);
      if (loop && loopLen > 0 && bin >= waveform.peaks.length) {
        bin = Math.floor(firstBin + ((bin - firstBin) % loopLen));
      }
      const peak = Math.min((waveform.peaks[bin] ?? 0) * gain, 1);
      const barHalf = Math.max(Math.pow(peak, 0.7) * (mid - 1), 0.5);
      ctx.fillRect(x, mid - barHalf, 1, barHalf * 2);
    }
  }, [waveform, sourceStart, sourceEnd, width, height, loop, color]);
  return <canvas ref={ref} className="wave-canvas" style={{ height }} />;
};

/** Waveforms dos arquivos de música/SFX que estão na timeline */
function useFileWaveforms(files: string[]): Record<string, FileWaveform> {
  const [loaded, setLoaded] = useState<Record<string, FileWaveform>>({});
  const key = [...new Set(files)].sort().join("|");
  useEffect(() => {
    let alive = true;
    for (const file of key ? key.split("|") : []) {
      getFileWaveform(file)
        .then((w) => alive && setLoaded((prev) => (prev[file] ? prev : { ...prev, [file]: w })))
        .catch(() => {
          // sem waveform o clipe aparece liso
        });
    }
    return () => {
      alive = false;
    };
  }, [key]);
  return loaded;
}

// sprites ficam carregados entre renders/remontagens da timeline
const spriteCache = new Map<string, Promise<HTMLImageElement>>();

function loadSprite(url: string): Promise<HTMLImageElement> {
  let p = spriteCache.get(url);
  if (!p) {
    p = new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => {
        spriteCache.delete(url);
        reject(new Error(`filmstrip não carregou: ${url}`));
      };
      img.src = url;
    });
    spriteCache.set(url, p);
  }
  return p;
}

/** Frames do bruto lado a lado; cada tile mostra o frame do instante sob ele */
const FilmCanvas: React.FC<{
  filmstrip: FilmstripData;
  sourceStart: number;
  sourceEnd: number;
  width: number;
  height: number;
}> = ({ filmstrip, sourceStart, sourceEnd, width, height }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  const [sprite, setSprite] = useState<HTMLImageElement | null>(null);
  useEffect(() => {
    let alive = true;
    loadSprite(filmstrip.url)
      .then((img) => alive && setSprite(img))
      .catch(() => alive && setSprite(null));
    return () => {
      alive = false;
    };
  }, [filmstrip.url]);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || !sprite) return;
    const dpr = window.devicePixelRatio || 1;
    const w = clamp(Math.floor(width * dpr), 1, MAX_FILM_PX);
    const h = Math.round(height * dpr);
    canvas.width = w;
    canvas.height = h;
    ctx.clearRect(0, 0, w, h);
    const frameW = sprite.naturalWidth / filmstrip.count;
    const frameH = sprite.naturalHeight;
    const tileW = Math.max(h * (frameW / frameH), 4);
    const span = sourceEnd - sourceStart;
    for (let x = 0; x < w; x += tileW) {
      // frame do instante no meio do tile
      const t = sourceStart + ((x + tileW / 2) / w) * span;
      const idx = clamp(Math.floor(t / filmstrip.interval), 0, filmstrip.count - 1);
      ctx.drawImage(sprite, idx * frameW, 0, frameW, frameH, x, 0, tileW, h);
    }
  }, [sprite, filmstrip, sourceStart, sourceEnd, width, height]);
  return <canvas ref={ref} className="film-canvas" style={{ height }} />;
};

interface TimelineProps {
  recipe: Recipe;
  waveforms: ProjectWaveforms | null;
  filmstrips: ProjectFilmstrips | null;
  playheadSeconds: number;
  selectedCaption: string | null;
  selectedOverlay: string | null;
  selectedMotion: string | null;
  onChange: (recipe: Recipe) => void;
  onSeek: (seconds: number) => void;
  onSelectCaption: (id: string | null) => void;
  onSelectOverlay: (id: string | null) => void;
  onSelectMotion: (id: string | null) => void;
  /** Item arrastado da biblioteca e solto num instante da timeline */
  onDropAsset: (asset: Asset, atSeconds: number) => void;
  tool: TimelineTool;
  onToolChange: (tool: TimelineTool) => void;
  selectedSegment: string | null;
  selectedAudioClip: string | null;
  onSelectSegment: (id: string | null) => void;
  onSelectAudioClip: (id: string | null) => void;
  /** Vários itens de uma vez (retângulo ou Shift/Ctrl+clique) */
  multiSelection: TimelineSelection | null;
  onMultiSelect: (s: TimelineSelection | null) => void;
  onDeleteMulti: () => void;
  /** Arquivos soltos do computador (vídeo, áudio, imagem), na trilha sob o cursor */
  onDropFiles: (files: File[], atSeconds: number, hovered: TrackId | null) => void;
  /** Menu do botão direito: ação no item `key` ("tipo:id"; null = espaço vazio) no instante `at` */
  onItemAction: (action: TimelineItemAction, key: string | null, at: number) => void;
  /** Há algo copiado (habilita Colar) */
  canPaste: boolean;
}

export const Timeline: React.FC<TimelineProps> = ({
  recipe,
  waveforms,
  filmstrips,
  playheadSeconds,
  selectedCaption,
  selectedOverlay,
  selectedMotion,
  onChange,
  onSeek,
  onSelectCaption,
  onSelectOverlay,
  onSelectMotion,
  onDropAsset,
  tool,
  onToolChange,
  selectedSegment,
  selectedAudioClip,
  onSelectSegment,
  onSelectAudioClip,
  multiSelection,
  onMultiSelect,
  onDeleteMulti,
  onDropFiles,
  onItemAction,
  canPaste,
}) => {
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const closeCtxMenu = useCallback(() => setCtxMenu(null), []);
  const ctxMenuRef = useDismiss(ctxMenu !== null, closeCtxMenu);
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  /** Retângulo de seleção em px do grid */
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const inMulti = (key: string) => (selectionHas(multiSelection, key) ? "multi" : "");
  const rulerRef = useRef<HTMLDivElement>(null);
  const [viewW, setViewW] = useState(900);
  const [zoom, setZoom] = useState(1);
  /** Instante sob o cursor durante um arrastar da biblioteca */
  const [dropAt, setDropAt] = useState<number | null>(null);
  /** Trilha que vai receber o que está sendo arrastado (regra das camadas) */
  const [dropTrack, setDropTrack] = useState<DropTarget | null>(null);
  const trackAt = (el: EventTarget | null): TrackId | null =>
    ((el as HTMLElement | null)?.closest?.("[data-track]") as HTMLElement | null)?.dataset.track as TrackId | null ?? null;
  // clipe de vídeo leva o som junto: acende também a trilha "Áudio do vídeo"
  const laneDrop = (track: TrackId) =>
    dropTrack !== null && (dropTrack === track || (dropTrack === "video" && track === "videoAudio")) ? "drop-target" : "";
  /** Onde a ferramenta de corte cortaria (linha guia sob o cursor) */
  const [bladeAt, setBladeAt] = useState<number | null>(null);
  /**
   * Trecho de vídeo sendo arrastado para outra posição da sequência: ele
   * segue o cursor (`left` em px, semitransparente) e o lugar onde vai cair
   * fica marcado na trilha enquanto os vizinhos deslizam
   */
  const [segDrag, setSegDrag] = useState<{ id: string; left: number } | null>(null);
  const draggingSeg = segDrag?.id ?? null;
  const fileWaves = useFileWaveforms(recipe.audioClips.map((c) => c.file));
  const pendingScroll = useRef<number | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setViewW(el.clientWidth);
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const segments = recipe.timeline.segments;
  const duration = Math.max(outputDuration(segments), 0.001);
  const laneW = Math.max(viewW - HEAD_W - 1, 120);
  const fitPps = (laneW - 24) / duration;
  const pxPerSec = fitPps * zoom;
  const contentW = Math.max(duration * pxPerSec + 24, laneW);
  const multiClip = recipe.sources.length > 1;
  /** Nome do arquivo enviado (sem extensão) ou o id em projetos antigos */
  const sourceLabel = (id: string) =>
    recipe.sources.find((s) => s.id === id)?.name?.replace(/\.[^.]+$/, "") || id;

  // Ctrl/⌘ + roda = zoom ancorado no cursor (listener nativo: precisa de passive:false)
  const zoomRef = useRef({ zoom, fitPps });
  zoomRef.current = { zoom, fitPps };
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const { zoom: z, fitPps: fit } = zoomRef.current;
      const rect = el.getBoundingClientRect();
      const cursorInLane = e.clientX - rect.left - HEAD_W;
      const t = (cursorInLane + el.scrollLeft) / (fit * z);
      const next = clamp(z * (e.deltaY < 0 ? 1.18 : 1 / 1.18), 1, MAX_ZOOM);
      pendingScroll.current = t * fit * next - cursorInLane;
      setZoom(next);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pendingScroll.current !== null) {
      el.scrollLeft = Math.max(0, pendingScroll.current);
      pendingScroll.current = null;
    }
  }, [zoom]);

  // playhead saiu da área visível (reprodução/seek): rola junto
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const x = playheadSeconds * pxPerSec;
    if (x < el.scrollLeft || x > el.scrollLeft + laneW - 32) {
      el.scrollLeft = Math.max(0, x - laneW * 0.2);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playheadSeconds]);

  const zoomTo = (next: number) => {
    const el = scrollRef.current;
    const z = clamp(next, 1, MAX_ZOOM);
    if (el) {
      // mantém o playhead no mesmo lugar da tela
      const screenX = playheadSeconds * pxPerSec - el.scrollLeft;
      pendingScroll.current = playheadSeconds * fitPps * z - screenX;
    }
    setZoom(z);
  };

  const timeAt = (clientX: number) => {
    const left = rulerRef.current?.getBoundingClientRect().left ?? 0;
    return clamp((clientX - left) / pxPerSec, 0, duration);
  };

  /** fromLine: pegou a própria agulha, que já está no lugar (não pula para o ponteiro) */
  const startScrub = (e: React.PointerEvent, fromLine = false) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (fromLine) e.stopPropagation();
    else onSeek(timeAt(e.clientX));
    const onMove = (ev: PointerEvent) => onSeek(timeAt(ev.clientX));
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  /**
   * Fundo vazio de uma trilha: clique = seek; arrastar = retângulo que
   * seleciona tudo o que tocar (Shift/Ctrl soma à seleção atual).
   */
  const laneDown = (e: React.PointerEvent) => {
    const t = e.target as HTMLElement;
    if (e.button !== 0 || (t !== e.currentTarget && !t.classList.contains("lane-empty"))) return;
    const grid = gridRef.current;
    if (tool === "blade" || !grid) return startScrub(e);
    e.preventDefault();
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    const base = additive ? multiSelection : null;
    const x0 = e.clientX;
    const y0 = e.clientY;
    let active = false;
    const onMove = (ev: PointerEvent) => {
      if (!active && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
      active = true;
      const g = grid.getBoundingClientRect();
      const r = {
        left: Math.min(x0, ev.clientX),
        right: Math.max(x0, ev.clientX),
        top: Math.min(y0, ev.clientY),
        bottom: Math.max(y0, ev.clientY),
      };
      setMarquee({ x: r.left - g.left, y: r.top - g.top, w: r.right - r.left, h: r.bottom - r.top });
      const keys = Array.from(grid.querySelectorAll<HTMLElement>("[data-sel]"))
        .filter((el) => {
          const b = el.getBoundingClientRect();
          return b.right > r.left && b.left < r.right && b.bottom > r.top && b.top < r.bottom;
        })
        .map((el) => el.dataset.sel!);
      const hit = selectionFromKeys(keys);
      onMultiSelect(base ? mergeSelections(base, hit) : selectionCount(hit) > 0 ? hit : null);
    };
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setMarquee(null);
      if (!active) {
        if (!additive) onMultiSelect(null);
        onSeek(timeAt(ev.clientX));
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  /** Shift/Ctrl+clique num bloco: põe ou tira da seleção (sem arrastar nem abrir) */
  const modifierTarget = (e: React.PointerEvent | React.MouseEvent): HTMLElement | null => {
    if (!(e.shiftKey || e.ctrlKey || e.metaKey) || e.button !== 0 || tool === "blade") return null;
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-sel]");
    if (!el || !gridRef.current?.contains(el)) return null;
    e.preventDefault();
    e.stopPropagation();
    return el;
  };

  const setSegments = (next: Segment[]) =>
    onChange({ ...recipe, timeline: { ...recipe.timeline, segments: next } });

  const startEdgeDrag = (e: React.PointerEvent, index: number, edge: "start" | "end") => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const orig = segments.map((s) => ({ ...s }));
    const sourceDur =
      recipe.sources.find((s) => s.id === orig[index].sourceId)?.durationInSeconds ?? Infinity;
    const onMove = (ev: PointerEvent) => {
      const deltaSec = (ev.clientX - startX) / pxPerSec;
      const next = orig.map((s) => ({ ...s }));
      const seg = next[index];
      if (edge === "start") {
        seg.sourceStart = round2(
          clamp(orig[index].sourceStart + deltaSec, 0, seg.sourceEnd - MIN_SEGMENT)
        );
      } else {
        seg.sourceEnd = round2(
          clamp(orig[index].sourceEnd + deltaSec, seg.sourceStart + MIN_SEGMENT, sourceDur)
        );
      }
      setSegments(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const setOverlays = (next: Overlay[]) => onChange({ ...recipe, overlays: next });

  /**
   * Arrasta/redimensiona um overlay direto na timeline (tempo do vídeo final).
   * "move" desloca preservando a duração; "start"/"end" ajustam as bordas.
   * Se não houve arrasto real, trata como clique (seleciona/desseleciona).
   */
  const startOverlayDrag = (e: React.PointerEvent, id: string, mode: "move" | "start" | "end") => {
    if (e.button !== 0) return; // botão direito abre o menu
    if (tool === "blade") return bladeItem(e, `overlay:${id}`);
    if (mode === "move" && inGroup(`overlay:${id}`)) {
      const o = recipe.overlays.find((x) => x.id === id);
      return o && startGroupDrag(e, `overlay:${id}`, o.start, o.end ?? duration);
    }
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const orig = recipe.overlays.map((o) => ({ ...o }));
    const idx = orig.findIndex((o) => o.id === id);
    if (idx < 0) return;
    const o0 = orig[idx];
    // overlay de mídia sobe/desce de linha arrastando na vertical (texto não tem linha)
    const isMedia = o0.kind !== "title";
    const topTrack = Math.min(OVERLAY_MAX_TRACK, overlayRows - 1);
    const freeIn = (track: number, start: number, end: number) =>
      !orig.some(
        (x) => x.id !== id && x.kind !== "title" && x.track === track && x.start < end - 1e-3 && start < (x.end ?? duration) - 1e-3
      );
    const end0 = o0.end ?? duration;
    const dur0 = Math.max(end0 - o0.start, MIN_SEGMENT);
    // bordas param no overlay vizinho (dois overlays nunca ao mesmo tempo)
    const lim = edgeLimits(laneSpansFor(recipe, `overlay:${id}`), o0.start, end0);
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - startX) > 3 || Math.abs(ev.clientY - startY) > 3) moved = true;
      const deltaSec = (ev.clientX - startX) / pxPerSec;
      const next = orig.map((o) => ({ ...o }));
      const o = next[idx];
      if (mode === "move") {
        const start = round2(clamp(o0.start + deltaSec, 0, duration - dur0));
        o.start = start;
        if (o0.end !== null) o.end = round2(start + dur0);
        if (isMedia) {
          // linhas desenhadas de cima (maior) para baixo: subir o mouse = linha maior
          const want = clamp(o0.track - Math.round((ev.clientY - startY) / ROW.overlay), 0, topTrack);
          // só troca para uma linha livre nesse tempo (senão o item andaria no tempo)
          if (want !== o0.track && freeIn(want, start, o.end ?? duration)) o.track = want;
        }
      } else if (mode === "start") {
        o.start = round2(clamp(o0.start + deltaSec, lim.minStart, end0 - MIN_SEGMENT));
        // B-roll: aparar a borda esquerda anda o ponto do vídeo junto (a imagem fica no lugar)
        o.mediaStart = overlayMediaStartForTrim(o0, o.start - o0.start);
      } else {
        o.end = round2(clamp(end0 + deltaSec, o0.start + MIN_SEGMENT, Math.min(duration, lim.maxEnd)));
      }
      setOverlays(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (!moved) onSelectOverlay(id === selectedOverlay ? null : id);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  /**
   * Bordas do bloco de legenda: apara ou estica quanto tempo ele fica na tela
   * (grava `start`/`end` no tempo das palavras; as palavras seguem a fala e
   * não mudam de lugar). Na fala contínua um bloco encosta no outro: esticar
   * por cima do vizinho apara o vizinho (voltar devolve o tempo dele). Não
   * entra em outro clipe.
   */
  const startCaptionDrag = (e: React.PointerEvent, id: string, edge: "start" | "end") => {
    if (e.button !== 0) return;
    if (tool === "blade") return bladeItem(e, `caption:${id}`);
    e.preventDefault();
    e.stopPropagation();
    const blocks = recipe.captions.blocks;
    const b0 = blocks.find((b) => b.id === id);
    const r0 = b0 ? captionBlockOutputRange(segments, b0) : null;
    if (!b0 || !r0) return;
    // vizinho do lado arrastado (mesmo clipe): é ele que cede tempo
    let neighbor: { id: string; range: { start: number; end: number } } | null = null;
    for (const b of blocks) {
      if (b.id === id || b.sourceId !== b0.sourceId) continue;
      const r = captionBlockOutputRange(segments, b);
      if (!r) continue;
      const before = r.start < r0.start;
      if (edge === "start" && before && (!neighbor || r.start > neighbor.range.start)) neighbor = { id: b.id, range: r };
      if (edge === "end" && !before && (!neighbor || r.start < neighbor.range.start)) neighbor = { id: b.id, range: r };
    }
    const lo = edge === "start" ? (neighbor ? neighbor.range.start + MIN_SEGMENT : 0) : r0.start + MIN_SEGMENT;
    const hi = edge === "start" ? r0.end - MIN_SEGMENT : neighbor ? neighbor.range.end - MIN_SEGMENT : duration;
    const toBlockTime = (out: number): number | null => {
      if (b0.sourceId === null) return out;
      const src = outputToSource(segments, out);
      return src && src.sourceId === b0.sourceId ? src.seconds : null;
    };
    const startX = e.clientX;
    const onMove = (ev: PointerEvent) => {
      const out = clamp((edge === "start" ? r0.start : r0.end) + (ev.clientX - startX) / pxPerSec, lo, hi);
      const t = toBlockTime(out);
      if (t === null) return; // passou para outro clipe: fica onde estava
      // por cima do vizinho: a borda dele anda junto; senão ele fica como era
      const overlaps =
        neighbor !== null && (edge === "end" ? out > neighbor.range.start : out < neighbor.range.end);
      const otherEdge = edge === "end" ? "start" : "end";
      onChange({
        ...recipe,
        captions: {
          ...recipe.captions,
          blocks: blocks.map((b) =>
            b.id === id ? { ...b, [edge]: round2(t) } : overlaps && b.id === neighbor!.id ? { ...b, [otherEdge]: round2(t) } : b
          ),
        },
      });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      onSelectCaption(id);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const moveSegment = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= segments.length) return;
    const next = [...segments];
    [next[index], next[target]] = [next[target], next[index]];
    setSegments(next);
  };

  // ─── Ferramenta de corte ───────────────────────────────────────────

  /** Instante do corte: gruda no playhead quando passa perto dele */
  const bladeTime = (clientX: number) => {
    const t = timeAt(clientX);
    return Math.abs(t - playheadSeconds) * pxPerSec < SNAP_PX ? playheadSeconds : t;
  };

  const bladeSegment = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setSegments(splitSegmentAt(segments, bladeTime(e.clientX)));
  };

  const setAudioClips = (next: AudioClip[]) => onChange({ ...recipe, audioClips: next });

  const bladeAudioClip = (e: React.PointerEvent, clip: AudioClip) => {
    e.preventDefault();
    e.stopPropagation();
    const parts = splitAudioClip(clip, bladeTime(e.clientX), `aud_${Date.now().toString(36)}`);
    if (!parts) return;
    setAudioClips(recipe.audioClips.flatMap((c) => (c.id === clip.id ? parts : [c])));
  };

  /** Lâmina em qualquer outro item (overlay, texto, motion, legenda): divide no instante */
  const bladeItem = (e: React.PointerEvent, key: string) => {
    e.preventDefault();
    e.stopPropagation();
    onChange(splitItemAt(recipe, key, bladeTime(e.clientX)));
  };

  /**
   * Clique num trecho de vídeo (ou no áudio dele): corta, seleciona ou, se
   * arrastar, muda o trecho de lugar na sequência. Ele entra onde o meio dele
   * passa do meio do vizinho; o que vive no tempo do bruto (legenda, motions,
   * cortes) vai junto, e o que vive no tempo final (overlays, áudio) fica.
   */
  const segmentPointerDown = (e: React.PointerEvent, seg: Segment) => {
    if (e.button !== 0 || e.target !== e.currentTarget) return;
    if (tool === "blade") return bladeSegment(e);
    const from = segments.findIndex((s) => s.id === seg.id);
    if (inGroup(`segment:${seg.id}`)) {
      return startGroupDrag(e, `segment:${seg.id}`, segmentPositions[from], segmentPositions[from] + segmentDuration(seg));
    }
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const others = segments.filter((s) => s.id !== seg.id);
    const dur = segmentDuration(seg);
    const left0 = segmentPositions[from] * pxPerSec;
    const maxLeft = Math.max(0, (duration - dur) * pxPerSec);
    let moved = false;
    let at = from;
    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - startX) < 4) return;
      if (!moved) {
        moved = true;
        document.body.classList.add("dragging-clip");
      }
      // o clipe fica preso ao cursor (no mesmo ponto em que foi pego)
      const left = clamp(left0 + ev.clientX - startX, 0, maxLeft);
      setSegDrag({ id: seg.id, left });
      if (others.length === 0) return;
      const center = left / pxPerSec + dur / 2;
      let idx = 0;
      let t = 0;
      for (const o of others) {
        const d = segmentDuration(o);
        if (center <= t + d / 2) break;
        idx++;
        t += d;
      }
      if (idx === at) return;
      at = idx;
      const next = [...others];
      next.splice(idx, 0, seg);
      setSegments(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setSegDrag(null);
      document.body.classList.remove("dragging-clip");
      if (!moved) onSelectSegment(seg.id === selectedSegment ? null : seg.id);
      else onSelectSegment(seg.id);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // ─── Clipes de áudio: mover, aparar, selecionar ─────────────────────

  /** Bordas para onde um clipe arrastado gruda */
  const snapPoints = (exceptId: string) => {
    const pts = [0, duration, playheadSeconds, ...segmentPositions];
    for (const c of recipe.audioClips) {
      if (c.id !== exceptId) pts.push(c.start, audioClipEnd(c));
    }
    return pts;
  };

  const snap = (t: number, points: number[]) => {
    let best = t;
    let bestPx = SNAP_PX;
    for (const p of points) {
      const px = Math.abs(p - t) * pxPerSec;
      if (px < bestPx) {
        best = p;
        bestPx = px;
      }
    }
    return best;
  };

  const startAudioDrag = (
    e: React.PointerEvent,
    clip: AudioClip,
    mode: "move" | "start" | "end",
    mediaDuration: number | null
  ) => {
    if (e.button !== 0) return;
    if (tool === "blade") return bladeAudioClip(e, clip);
    if (mode === "move" && inGroup(`audio:${clip.id}`)) {
      return startGroupDrag(e, `audio:${clip.id}`, clip.start, audioClipEnd(clip));
    }
    e.preventDefault();
    e.stopPropagation();
    onSelectAudioClip(clip.id);
    const startX = e.clientX;
    const points = snapPoints(clip.id);
    const end0 = audioClipEnd(clip);
    // sem loop, o clipe não passa do fim do arquivo
    const maxEnd = clip.loop || mediaDuration === null ? Infinity : clip.start + (mediaDuration - clip.offset);
    // música: as bordas param na música vizinha (duas trilhas nunca juntas)
    const lim =
      clip.kind === "music"
        ? edgeLimits(laneSpansFor(recipe, `audio:${clip.id}`), clip.start, end0)
        : { minStart: 0, maxEnd: Infinity };
    const minStart = Math.max(lim.minStart, clip.loop ? 0 : Math.max(0, clip.start - clip.offset));
    const onMove = (ev: PointerEvent) => {
      const deltaSec = (ev.clientX - startX) / pxPerSec;
      let next: AudioClip;
      if (mode === "move") {
        let start = clip.start + deltaSec;
        // gruda pelo início ou pelo fim, o que estiver mais perto de uma borda
        const byStart = snap(start, points) - start;
        const byEnd = snap(start + clip.duration, points) - (start + clip.duration);
        if (byStart !== 0 && (byEnd === 0 || Math.abs(byStart) <= Math.abs(byEnd))) start += byStart;
        else start += byEnd;
        next = { ...clip, start: round2(clamp(start, 0, Math.max(duration - MIN_AUDIO_CLIP_SECONDS, 0))) };
      } else if (mode === "start") {
        const start = round2(clamp(snap(clip.start + deltaSec, points), minStart, end0 - MIN_AUDIO_CLIP_SECONDS));
        const moved = start - clip.start;
        next = {
          ...clip,
          start,
          duration: round2(end0 - start),
          offset: round2(Math.max(0, clip.offset + moved)),
        };
      } else {
        const end = round2(clamp(snap(end0 + deltaSec, points), clip.start + MIN_AUDIO_CLIP_SECONDS, Math.min(maxEnd, lim.maxEnd)));
        next = { ...clip, duration: round2(end - clip.start) };
      }
      setAudioClips(recipe.audioClips.map((c) => (c.id === clip.id ? next : c)));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // ─── Vários itens selecionados: arrastar o grupo ───────────────────

  /** O item faz parte de uma seleção de vários (arrastá-lo leva todos) */
  const inGroup = (key: string) => selectionCount(multiSelection) > 1 && selectionHas(multiSelection, key);

  /** O clique que vem depois de um arrasto em grupo não abre o item (legenda seleciona no click) */
  const groupDragged = useRef(false);

  /**
   * Arrasta todos os selecionados juntos pelo item pego (`start`/`end` dele no
   * vídeo final), por qualquer item do grupo — trecho, legenda, motion,
   * overlay, texto ou áudio (`moveTimelineItems`: com trecho na seleção, o
   * bloco de trechos muda de lugar e a legenda vai grudada nele). Gruda pelas
   * bordas do item pego nas dos itens de fora do grupo. Clique sem arrastar
   * seleciona só aquele item.
   */
  const startGroupDrag = (e: React.PointerEvent, key: string, start: number, end: number) => {
    const sel = multiSelection;
    if (!sel) return;
    e.preventDefault();
    e.stopPropagation();
    const orig = recipe;
    const keys = new Set(selectionKeys(sel));
    const points = [
      0,
      duration,
      playheadSeconds,
      ...segmentPositions,
      ...orig.audioClips.filter((c) => !keys.has(`audio:${c.id}`)).flatMap((c) => [c.start, audioClipEnd(c)]),
      ...placedMotions.filter((p) => !keys.has(`motion:${p.motion.id}`)).flatMap((p) => [p.outputStart, p.outputEnd]),
      ...orig.overlays.filter((o) => !keys.has(`overlay:${o.id}`)).flatMap((o) => [o.start, o.end ?? duration]),
    ];
    const startX = e.clientX;
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - startX) < 4) return;
      if (!moved) {
        moved = true;
        groupDragged.current = true;
        document.body.classList.add("dragging-clip");
      }
      let d = (ev.clientX - startX) / pxPerSec;
      // gruda pelo início ou pelo fim do item pego, o que estiver mais perto de uma borda
      const byStart = snap(start + d, points) - (start + d);
      const byEnd = snap(end + d, points) - (end + d);
      if (byStart !== 0 && (byEnd === 0 || Math.abs(byStart) <= Math.abs(byEnd))) d += byStart;
      else d += byEnd;
      onChange(moveTimelineItems(orig, sel, d));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.classList.remove("dragging-clip");
      if (moved) {
        window.setTimeout(() => (groupDragged.current = false), 0);
        return;
      }
      const id = key.slice(key.indexOf(":") + 1);
      if (key.startsWith("segment:")) onSelectSegment(id);
      else if (key.startsWith("audio:")) onSelectAudioClip(id);
      else if (key.startsWith("overlay:")) onSelectOverlay(id);
      else if (key.startsWith("motion:")) onSelectMotion(id);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // ─── Motions: adiantar, atrasar, aparar ────────────────────────────

  /** Inícios das palavras no vídeo final: motions costumam nascer numa palavra */
  const wordStarts = () => {
    const pts: number[] = [];
    for (const b of recipe.captions.blocks) {
      for (const w of b.words) {
        const t = blockOutputStart(segments, b.sourceId, w.start);
        if (t !== null) pts.push(t);
      }
    }
    return pts;
  };

  const startMotionDrag = (
    e: React.PointerEvent,
    m: Motion,
    outputStart: number,
    mode: "move" | "start" | "end"
  ) => {
    if (e.button !== 0) return;
    if (tool === "blade") return bladeItem(e, `motion:${m.id}`);
    if (mode === "move" && inGroup(`motion:${m.id}`)) {
      return startGroupDrag(e, `motion:${m.id}`, outputStart, outputStart + m.durationSeconds);
    }
    e.preventDefault();
    e.stopPropagation();
    onSelectMotion(m.id);
    const startX = e.clientX;
    const end0 = outputStart + m.durationSeconds;
    // bordas param no motion vizinho da mesma camada (texto com texto, elemento com elemento...)
    const lim = edgeLimits(laneSpansFor(recipe, `motion:${m.id}`), outputStart, end0);
    const points = [
      0,
      duration,
      playheadSeconds,
      ...segmentPositions,
      ...wordStarts(),
      ...placedMotions
        .filter((p) => p.motion.id !== m.id)
        .flatMap((p) => [p.outputStart, p.outputEnd]),
    ];
    const onMove = (ev: PointerEvent) => {
      const deltaSec = (ev.clientX - startX) / pxPerSec;
      if (Math.abs(ev.clientX - startX) < 3) return;
      let start = outputStart;
      let dur = m.durationSeconds;
      if (mode === "move") {
        start = outputStart + deltaSec;
        // gruda pelo início ou pelo fim, o que estiver mais perto de uma borda
        const byStart = snap(start, points) - start;
        const byEnd = snap(start + dur, points) - (start + dur);
        if (byStart !== 0 && (byEnd === 0 || Math.abs(byStart) <= Math.abs(byEnd))) start += byStart;
        else start += byEnd;
      } else if (mode === "start") {
        start = clamp(snap(outputStart + deltaSec, points), lim.minStart, end0 - 0.1);
        dur = end0 - start;
      } else {
        dur = Math.min(snap(end0 + deltaSec, points), lim.maxEnd) - outputStart;
      }
      onChange(retimeMotion(recipe, m.id, start, dur));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  let cursor = 0;
  const segmentPositions = segments.map((s) => {
    const left = cursor;
    cursor += s.sourceEnd - s.sourceStart;
    return left;
  });

  // cortes entram aplicados; pendente só sobra em projeto de antes dessa mudança
  const pendingCuts = recipe.timeline.suggestedCuts.filter((c) => c.status === "pending");
  const placedMotions = placeMotions(recipe, true);
  const effectMotions = placedMotions.filter((p) => isVideoEffect(p.motion));
  const drawnMotions = placedMotions.filter((p) => !isVideoEffect(p.motion));
  const spoken = recipe.captions.blocks.length;

  const { major, minor } = rulerStep(pxPerSec);
  const ticks: React.ReactNode[] = [];
  for (let i = 0, t = 0; t <= duration + 1e-6; i++, t = i * minor) {
    const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
    const left = t * pxPerSec;
    ticks.push(<span key={`t${i}`} className={`tick ${isMajor ? "major" : "minor"}`} style={{ left }} />);
    if (isMajor) {
      ticks.push(
        <span key={`l${i}`} className="tick-label" style={{ left }}>
          {fmtRuler(t, major)}
        </span>
      );
    }
  }

  const musicClips = recipe.audioClips.filter((c) => c.kind === "music");
  const sfxClips = recipe.audioClips.filter((c) => c.kind === "sfx");
  const voiceClips = recipe.audioClips.filter((c) => c.kind === "voice");

  // motions: sub-linhas por camada em uso (câmera, texto, elemento, tela
  // cheia), na ordem das camadas; dois motions da mesma camada ao mesmo tempo
  // (permitido) descem para outra sub-linha dessa camada
  const motionRowById = new Map<string, number>();
  let motionRowCount = 0;
  for (const layer of MOTION_LAYER_ORDER) {
    const inLayer = drawnMotions.filter((p) => MOTION_REGISTRY[p.motion.kind].layer === layer);
    if (inLayer.length === 0) continue;
    const packed = packRows(inLayer.map((p) => ({ id: p.motion.id, start: p.outputStart, end: p.outputEnd })));
    for (const { item, row } of packed) motionRowById.set(item.id, motionRowCount + row);
    motionRowCount += Math.max(...packed.map((x) => x.row)) + 1;
  }
  const motionRows = Math.max(1, motionRowCount);
  const motionRowOf = (m: Motion) => motionRowById.get(m.id) ?? 0;
  // efeitos podem tocar juntos: os sobrepostos descem para outra sub-linha
  const sfxRowOf = new Map(
    packRows(sfxClips.map((c) => ({ id: c.id, start: c.start, end: audioClipEnd(c) }))).map((x) => [x.item.id, x.row])
  );
  const sfxRows = Math.max(1, ...[...sfxRowOf.values()].map((r) => r + 1));
  // narrações também podem se sobrepor (duas tomadas): descem de sub-linha
  const voiceRowOf = new Map(
    packRows(voiceClips.map((c) => ({ id: c.id, start: c.start, end: audioClipEnd(c) }))).map((x) => [x.item.id, x.row])
  );
  const voiceRows = Math.max(1, ...[...voiceRowOf.values()].map((r) => r + 1));
  // textos livres ficam fora da regra de camada: os sobrepostos descem de sub-linha
  const titleOverlays = recipe.overlays.filter((o) => o.kind === "title");
  const mediaOverlays = recipe.overlays.filter((o) => o.kind !== "title");
  const textRowOf = new Map(
    packRows(titleOverlays.map((o) => ({ id: o.id, start: o.start, end: o.end ?? duration }))).map((x) => [
      x.item.id,
      x.row,
    ])
  );
  const textRows = Math.max(1, ...[...textRowOf.values()].map((r) => r + 1));
  // overlays de mídia: uma linha por `track` em uso + uma vazia em cima para
  // arrastar (fundo embaixo, transição por cima); a de cima fica na frente
  const usedTracks = Math.max(-1, ...mediaOverlays.map((o) => o.track));
  const overlayRows = mediaOverlays.length === 0 ? 1 : Math.min(OVERLAY_MAX_TRACK + 1, usedTracks + 2);
  const overlayRowOf = (o: Overlay) => overlayRows - 1 - o.track;
  const laneHeight = (l: VisualLayer) =>
    l === "motions" ? ROW.motion * motionRows : l === "overlays" ? ROW.overlay * overlayRows : LAYER_ROW[l];
  /** Bloco numa sub-linha: posição explícita no lugar do top/bottom fixo do CSS */
  const subRow = (row: number, rowH: number): React.CSSProperties => ({ top: row * rowH + 4, bottom: "auto", height: rowH - 8 });

  /** Bloco de motion; `sub`: na trilha Motions, em sub-linha pela camada (efeitos de vídeo têm trilha própria) */
  const motionBlock = ({ motion: m, outputStart }: (typeof placedMotions)[number], sub: boolean) => (
    <div
      key={m.id}
      data-sel={`motion:${m.id}`}
      className={`blk mo-blk kind-${m.kind} status-${m.status} ${selectedMotion === m.id ? "selected" : ""} ${inMulti(`motion:${m.id}`)}`}
      style={{
        left: outputStart * pxPerSec,
        width: Math.max(m.durationSeconds * pxPerSec, 12),
        ...(sub && motionRows > 1 ? subRow(motionRowOf(m), ROW.motion) : {}),
      }}
      title={`${MOTION_LABEL[m.kind]} · camada ${LAYER_LABEL[MOTION_REGISTRY[m.kind].layer]}${m.status === "pending" ? " (sugestão)" : ""} · ${motionSummary(m)}${m.note ? ` · ${m.note}` : ""}`}
      onPointerDown={(e) => startMotionDrag(e, m, outputStart, "move")}
    >
      <div className="handle handle-l" onPointerDown={(e) => startMotionDrag(e, m, outputStart, "start")} />
      {motionSummary(m) || MOTION_LABEL[m.kind]}
      <div className="handle handle-r" onPointerDown={(e) => startMotionDrag(e, m, outputStart, "end")} />
    </div>
  );

  const renderAudioClip = (c: AudioClip) => {
    const wave = fileWaves[c.file];
    const mediaDuration = wave?.durationSeconds ?? c.mediaDurationSeconds;
    const width = c.duration * pxPerSec;
    const drag = (mode: "move" | "start" | "end") => (e: React.PointerEvent) =>
      startAudioDrag(e, c, mode, mediaDuration);
    return (
      <div
        key={c.id}
        data-sel={`audio:${c.id}`}
        className={`clip aclip kind-${c.kind} ${c.motionId ? "linked" : ""} ${c.status === "pending" ? "pending" : ""} ${selectedAudioClip === c.id ? "selected" : ""} ${inMulti(`audio:${c.id}`)}`}
        style={{
          left: c.start * pxPerSec,
          width: Math.max(width, 4),
          ...(c.kind === "sfx" && sfxRows > 1 ? subRow(sfxRowOf.get(c.id) ?? 0, ROW.sfx) : {}),
          ...(c.kind === "voice" && voiceRows > 1 ? subRow(voiceRowOf.get(c.id) ?? 0, ROW.voice) : {}),
        }}
        title={`${c.status === "pending" ? "Sugestão da IA (só no preview até aceitar) · " : ""}${fileName(c.file)} · ${c.start.toFixed(2)}s → ${audioClipEnd(c).toFixed(2)}s · ${Math.round(c.volume * 100)}%${c.loop ? " · loop" : ""}${c.motionId ? " · som de motion (acompanha o motion)" : ""}`}
        onPointerDown={drag("move")}
      >
        {wave && (
          <WaveCanvas
            waveform={wave}
            sourceStart={c.offset}
            sourceEnd={c.offset + c.duration}
            width={width}
            height={ROW[c.kind] - 10}
            loop={c.loop}
            color={
              c.kind === "music"
                ? "oklch(0.86 0.11 155 / 0.75)"
                : c.kind === "voice"
                  ? "oklch(0.86 0.1 20 / 0.8)"
                  : "oklch(0.9 0.12 80 / 0.8)"
            }
          />
        )}
        {width > 40 && (
          <span className="clip-label">
            {c.status === "pending" ? "sugestão · " : c.motionId ? "♪ " : ""}
            {fileName(c.file)}
          </span>
        )}
        <Ramps inSec={c.fadeInSeconds} outSec={c.fadeOutSeconds} pxPerSec={pxPerSec} />
        <VolumeLine
          volume={c.volume}
          disabled={tool === "blade"}
          onStart={() => onSelectAudioClip(c.id)}
          onChange={(volume) => setAudioClips(recipe.audioClips.map((x) => (x.id === c.id ? { ...x, volume } : x)))}
        />
        <div className="handle handle-l" onPointerDown={drag("start")} />
        <div className="handle handle-r" onPointerDown={drag("end")} />
      </div>
    );
  };

  // ─── Menu do botão direito ─────────────────────────────────────────

  const openContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-sel]");
    const key = el?.dataset.sel ?? null;
    // o item clicado vira o selecionado (a não ser que já esteja numa seleção múltipla)
    if (key && !selectionHas(multiSelection, key)) {
      const id = key.slice(key.indexOf(":") + 1);
      if (key.startsWith("segment:")) onSelectSegment(id);
      else if (key.startsWith("audio:")) onSelectAudioClip(id);
      else if (key.startsWith("overlay:")) onSelectOverlay(id);
      else if (key.startsWith("motion:")) onSelectMotion(id);
      else if (key.startsWith("caption:")) onSelectCaption(id);
    }
    setCtxMenu({
      x: Math.min(e.clientX, window.innerWidth - 230),
      y: Math.min(e.clientY, window.innerHeight - 300),
      key,
      at: clamp(timeAt(e.clientX), 0, duration),
    });
  };

  const renderContextMenu = (m: ContextMenuState) => {
    const kind = m.key ? m.key.slice(0, m.key.indexOf(":")) : null;
    const motion = kind === "motion" ? recipe.motions.find((x) => x.id === m.key!.slice(7)) : undefined;
    const run = (action: TimelineItemAction) => {
      setCtxMenu(null);
      onItemAction(action, m.key, m.at);
    };
    const item = (action: TimelineItemAction, label: string, icon: Parameters<typeof Icon>[0]["name"], kbd?: string, disabled = false) => (
      <button key={action} className={`menu-item ${action === "delete" ? "danger" : ""}`} disabled={disabled} onClick={() => run(action)}>
        <Icon name={icon} size={14} />
        {label}
        {kbd && <span className="ctx-kbd"><Kbd>{kbd}</Kbd></span>}
      </button>
    );
    const editable = kind === "segment" || kind === "audio" || kind === "overlay" || kind === "motion";
    const splittable = editable || kind === "caption";
    // som de um vídeo vira clipe na trilha de Efeitos (trecho ainda com som, ou overlay de vídeo)
    const itemId = m.key ? m.key.slice(m.key.indexOf(":") + 1) : "";
    const extractable =
      (kind === "segment" && segments.some((s) => s.id === itemId && !s.muted)) ||
      (kind === "overlay" && recipe.overlays.some((o) => o.id === itemId && o.kind === "video"));
    return (
      <div ref={ctxMenuRef} className="popover ctx-menu" style={{ left: m.x, top: m.y }} onContextMenu={(e) => e.preventDefault()}>
        {motion?.status === "pending" && (
          <>
            {item("accept", "Aceitar sugestão", "check")}
            {item("reject", "Recusar sugestão", "x")}
            <div className="ctx-sep" />
          </>
        )}
        {editable && (
          <>
            {item("cut", "Recortar", "scissors", "Ctrl X")}
            {item("copy", "Copiar", "copy", "Ctrl C")}
          </>
        )}
        {/* sem nada copiado o item fica desabilitado (cinza): o rótulo não precisa explicar */}
        {kind !== "caption" && item("paste", "Colar", "plus", "Ctrl V", !canPaste)}
        {editable && item("duplicate", "Duplicar", "layers", "Ctrl D")}
        {splittable && item("split", "Dividir aqui", "fit")}
        {extractable && item("extractAudio", "Extrair áudio", "music")}
        {kind === "segment" && (
          <>
            <div className="ctx-sep" />
            {item("copySettings", "Copiar ajustes do take", "copy")}
            {item("pasteSettings", "Colar ajustes", "plus", undefined, readTakeSettings() === null)}
          </>
        )}
        {m.key && (
          <>
            <div className="ctx-sep" />
            {item("delete", kind === "caption" ? "Apagar legenda" : "Apagar", "trash", "Del")}
          </>
        )}
      </div>
    );
  };

  const zoomSlider = Math.log(zoom) / Math.log(MAX_ZOOM);

  const moveLayer = (layer: VisualLayer, delta: -1 | 1) => {
    const order = [...recipe.layerOrder];
    const i = order.indexOf(layer);
    const j = i + delta;
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    onChange({ ...recipe, layerOrder: order });
  };

  const head = (cls: string, name: string, meta: React.ReactNode, layer?: VisualLayer) => {
    const i = layer ? recipe.layerOrder.indexOf(layer) : -1;
    return (
      <div className={`tl-head ${cls}`}>
        <span className="th-swatch" />
        <span className="th-name">{name}</span>
        <span className="th-meta">{meta}</span>
        {layer && (
          <span className="th-order">
            <button
              className="icon ghost"
              title="Subir: passa na frente da camada de cima"
              disabled={i === 0}
              onClick={() => moveLayer(layer, -1)}
            >
              <Icon name="chevronUp" size={12} />
            </button>
            <button
              className="icon ghost"
              title="Descer: vai para trás da camada de baixo"
              disabled={i === recipe.layerOrder.length - 1}
              onClick={() => moveLayer(layer, 1)}
            >
              <Icon name="chevronDown" size={12} />
            </button>
          </span>
        )}
      </div>
    );
  };

  /** Onde o trecho arrastado vai cair: contorno tracejado no lugar dele na sequência */
  const segSlotIndex = segDrag ? segments.findIndex((s) => s.id === segDrag.id) : -1;
  const segSlot =
    segSlotIndex >= 0 ? (
      <div
        className="seg-slot"
        style={{
          left: segmentPositions[segSlotIndex] * pxPerSec,
          width: segmentDuration(segments[segSlotIndex]) * pxPerSec,
        }}
      />
    ) : null;

  // trilhas visuais: renderizadas na ordem de layerOrder (a de cima cobre a de baixo)
  const visualLanes: Record<VisualLayer, React.ReactNode> = {
    video: (
      <>
        {/* vídeo */}
        {head("trk-video", "Vídeo", segments.length, "video")}
        <div className={`tl-lane ${laneDrop("video")} ${segDrag ? "reordering" : ""}`} data-track="video" onPointerDown={laneDown}>
          {segSlot}
          {segments.map((seg, i) => {
            const width = (seg.sourceEnd - seg.sourceStart) * pxPerSec;
            return (
              <div
                key={seg.id}
                data-sel={`segment:${seg.id}`}
                className={`clip seg-clip ${selectedSegment === seg.id ? "selected" : ""} ${draggingSeg === seg.id ? "dragging" : ""} ${inMulti(`segment:${seg.id}`)}`}
                style={{ left: segDrag?.id === seg.id ? segDrag.left : segmentPositions[i] * pxPerSec, width }}
                title={`${sourceLabel(seg.sourceId)} · ${seg.sourceStart.toFixed(2)}s → ${seg.sourceEnd.toFixed(2)}s (bruto)${segments.length > 1 ? " · arraste para mudar de lugar" : ""}`}
                onPointerDown={(e) => segmentPointerDown(e, seg)}
              >
                {filmstrips?.[seg.sourceId] && (
                  <FilmCanvas
                    filmstrip={filmstrips[seg.sourceId]}
                    sourceStart={seg.sourceStart}
                    sourceEnd={seg.sourceEnd}
                    width={width}
                    height={ROW.video - 10}
                  />
                )}
                {width > 46 && (
                  <span className="clip-label">
                    {multiClip ? `${sourceLabel(seg.sourceId)} · ` : ""}
                    {(seg.sourceEnd - seg.sourceStart).toFixed(1)}s
                  </span>
                )}
                <Ramps inSec={seg.enter?.duration ?? 0} outSec={seg.exit?.duration ?? 0} pxPerSec={pxPerSec} />
                <div className="handle handle-l" onPointerDown={(e) => startEdgeDrag(e, i, "start")} />
                {multiClip && (
                  <span className="clip-move" onPointerDown={(e) => e.stopPropagation()}>
                    <button title="Mover para a esquerda" onClick={() => moveSegment(i, -1)}>
                      <Icon name="chevronLeft" size={12} />
                    </button>
                    <button title="Mover para a direita" onClick={() => moveSegment(i, 1)}>
                      <Icon name="chevronRight" size={12} />
                    </button>
                  </span>
                )}
                <div className="handle handle-r" onPointerDown={(e) => startEdgeDrag(e, i, "end")} />
              </div>
            );
          })}
        </div>
        {/* efeitos de vídeo (zoom/punch-in): agem no próprio vídeo, andam junto com a trilha dele */}
        {head("trk-effect", "Efeitos de vídeo", effectMotions.length || "")}
        <div className="tl-lane alt" data-track="effects" onPointerDown={laneDown}>
          {effectMotions.length === 0 && <span className="lane-empty">Sem efeitos</span>}
          {effectMotions.map((p) => motionBlock(p, false))}
        </div>
      </>
    ),
    captions: (
      <>
        {/* legenda */}
        {head("trk-caption", "Legenda", spoken, "captions")}
        <div className={`tl-lane alt ${laneDrop("captions")}`} data-track="captions" onPointerDown={laneDown}>
          {spoken === 0 && <span className="lane-empty">Transcreva para gerar a legenda</span>}
          {recipe.captions.blocks.map((block) => {
            // mesma regra do preview: palavra cortada some, o resto do bloco fica
            const range = captionBlockOutputRange(segments, block);
            if (range === null) return null;
            const { start, end } = range;
            const text = keptCaptionWords(segments, block)
              .map((w) => w.text)
              .join(" ");
            return (
              <div
                key={block.id}
                data-sel={`caption:${block.id}`}
                className={`blk cap-blk ${selectedCaption === block.id ? "selected" : ""} ${block.sourceId === null ? "narration" : ""} ${inMulti(`caption:${block.id}`)}`}
                style={{ left: start * pxPerSec, width: Math.max((end - start) * pxPerSec, 10) }}
                onPointerDown={(e) =>
                  tool === "blade" && e.button === 0
                    ? bladeItem(e, `caption:${block.id}`)
                    : e.button === 0 && inGroup(`caption:${block.id}`) // as alças param o evento antes
                      ? startGroupDrag(e, `caption:${block.id}`, start, end)
                      : e.stopPropagation()
                }
                onClick={() =>
                  tool !== "blade" && !groupDragged.current && onSelectCaption(block.id === selectedCaption ? null : block.id)
                }
                title={text}
              >
                <div
                  className="handle handle-l"
                  title="Arraste para mudar quando a legenda aparece"
                  onPointerDown={(e) => startCaptionDrag(e, block.id, "start")}
                  onClick={(e) => e.stopPropagation()}
                />
                <span className="cap-blk-text">{text}</span>
                <div
                  className="handle handle-r"
                  title="Arraste para mudar quando a legenda some"
                  onPointerDown={(e) => startCaptionDrag(e, block.id, "end")}
                  onClick={(e) => e.stopPropagation()}
                />
              </div>
            );
          })}
        </div>
      </>
    ),
    motions: (
      <>
        {/* motions */}
        {head(
        "trk-motion",
        "Motions",
        recipe.motions.filter((m) => m.status !== "rejected" && !isVideoEffect(m)).length,
        "motions"
        )}
        <div className={`tl-lane ${laneDrop("motions")}`} data-track="motions" onPointerDown={laneDown}>
          {drawnMotions.length === 0 && <span className="lane-empty">Sem motions</span>}
          {drawnMotions.map((p) => motionBlock(p, true))}
        </div>
      </>
    ),
    overlays: (
      <>
        {/* textos livres (headline, avisos): trilha própria, à parte da legenda; podem conviver (sub-linhas) */}
        {head("trk-text", "Textos", titleOverlays.length)}
        <div className="tl-lane" data-track="texts" onPointerDown={laneDown}>
          {titleOverlays.length === 0 && <span className="lane-empty">Sem textos · aba Texto › Headline ou Texto</span>}
          {titleOverlays.map((o) => {
            const end = o.end ?? duration;
            return (
              <div
                key={o.id}
                data-sel={`overlay:${o.id}`}
                className={`blk ov-blk txt-blk ${selectedOverlay === o.id ? "selected" : ""} ${inMulti(`overlay:${o.id}`)}`}
                style={{
                  left: o.start * pxPerSec,
                  width: Math.max((end - o.start) * pxPerSec, 16),
                  ...(textRows > 1 ? subRow(textRowOf.get(o.id) ?? 0, ROW.overlay) : {}),
                }}
                onPointerDown={(e) => startOverlayDrag(e, o.id, "move")}
                title={o.text}
              >
                <Ramps inSec={o.enter?.duration ?? 0} outSec={o.exit?.duration ?? 0} pxPerSec={pxPerSec} />
                <div className="handle handle-l" onPointerDown={(e) => startOverlayDrag(e, o.id, "start")} />
                {o.text.replace(/\s+/g, " ")}
                <div className="handle handle-r" onPointerDown={(e) => startOverlayDrag(e, o.id, "end")} />
              </div>
            );
          })}
        </div>

        {/* overlays de mídia */}
        {head("trk-overlay", "Overlays", mediaOverlays.length, "overlays")}
        <div
          className={`tl-lane alt ${laneDrop("overlays")}`}
          data-track="overlays"
          onPointerDown={laneDown}
          style={
            overlayRows > 1
              ? {
                  backgroundImage: `repeating-linear-gradient(to bottom, transparent 0 ${ROW.overlay - 1}px, var(--line, rgba(255,255,255,0.08)) ${ROW.overlay - 1}px ${ROW.overlay}px)`,
                }
              : undefined
          }
        >
          {mediaOverlays.length === 0 && <span className="lane-empty">Sem overlays</span>}
          {mediaOverlays.map((o) => {
            const end = o.end ?? duration;
            return (
              <div
                key={o.id}
                data-sel={`overlay:${o.id}`}
                className={`blk ov-blk ${selectedOverlay === o.id ? "selected" : ""} ${inMulti(`overlay:${o.id}`)}`}
                style={{
                  left: o.start * pxPerSec,
                  width: Math.max((end - o.start) * pxPerSec, 16),
                  ...(overlayRows > 1 ? subRow(overlayRowOf(o), ROW.overlay) : {}),
                }}
                onPointerDown={(e) => startOverlayDrag(e, o.id, "move")}
                title={`${o.file ?? ""} · linha ${o.track + 1}${overlayRows > 1 ? " (arraste para cima/baixo para trocar de linha; a de cima fica na frente)" : ""}`}
              >
                <Ramps inSec={o.enter?.duration ?? 0} outSec={o.exit?.duration ?? 0} pxPerSec={pxPerSec} />
                <div className="handle handle-l" onPointerDown={(e) => startOverlayDrag(e, o.id, "start")} />
                {o.text || o.file?.split("/").pop()}
                <div className="handle handle-r" onPointerDown={(e) => startOverlayDrag(e, o.id, "end")} />
              </div>
            );
          })}
        </div>
      </>
    ),
  };


  return (
    <div className="timeline">
      <div className="tl-toolbar">
        <span className="tl-stats">
          {segments.length} {segments.length === 1 ? "trecho" : "trechos"} ·{" "}
          {duration.toFixed(1)}s no corte
        </span>
        {pendingCuts.length > 0 && (
          <button
            className="sm primary"
            title="Projeto antigo: cortes detectados antes de eles entrarem aplicados"
            onClick={() => onChange(applyCutSuggestions(recipe))}
          >
            <Icon name="scissors" size={13} />
            Aplicar cortes pendentes ({pendingCuts.length})
          </button>
        )}
        {multiSelection && selectionCount(multiSelection) > 0 && (
          <span
            className="tl-multi"
            title="Arraste qualquer um dos itens para mover todos juntos (trechos de vídeo levam a legenda grudada)"
          >
            <strong>{selectionCount(multiSelection)}</strong>&nbsp;selecionado(s)
            {multiSelection.segments.length > 0 && multiSelection.segments.length >= segments.length && (
              <span className="tl-multi-note" title="O vídeo precisa de ao menos um trecho">
                &nbsp;· trechos ficam
              </span>
            )}
            <button className="sm danger" title="Apaga tudo o que está selecionado (Delete) · Ctrl+Z desfaz" onClick={onDeleteMulti}>
              <Icon name="trash" size={13} /> Apagar
            </button>
            <button className="sm icon ghost" title="Limpar seleção (Esc)" onClick={() => onMultiSelect(null)}>
              <Icon name="x" size={13} />
            </button>
          </span>
        )}
        <div className="tl-tools" role="radiogroup" aria-label="Ferramenta">
          <button
            className={`sm icon ghost ${tool === "select" ? "active" : ""}`}
            role="radio"
            aria-checked={tool === "select"}
            title="Seleção (V): clique seleciona, arraste move · arraste no fundo seleciona vários · Shift/Ctrl+clique soma · Delete apaga · Ctrl+D duplica"
            onClick={() => onToolChange("select")}
          >
            <Icon name="pointer" size={15} />
          </button>
          <button
            className={`sm icon ghost ${tool === "blade" ? "active" : ""}`}
            role="radio"
            aria-checked={tool === "blade"}
            title="Corte (C): clique em qualquer item da timeline (vídeo, áudio, texto, overlay, motion, legenda) para dividir"
            onClick={() => onToolChange("blade")}
          >
            <Icon name="scissors" size={15} />
          </button>
        </div>
        <div className="tl-zoom">
          <button className="sm icon ghost" title="Diminuir zoom" onClick={() => zoomTo(zoom / 1.4)}>
            <Icon name="zoomOut" size={15} />
          </button>
          <div className="slider">
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={zoomSlider}
              aria-label="Zoom da timeline"
              style={{ "--fill": `${zoomSlider * 100}%` } as React.CSSProperties}
              onChange={(e) => zoomTo(Math.pow(MAX_ZOOM, Number(e.target.value)))}
            />
          </div>
          <button className="sm icon ghost" title="Aumentar zoom (Ctrl + roda)" onClick={() => zoomTo(zoom * 1.4)}>
            <Icon name="zoomIn" size={15} />
          </button>
          <button className="sm ghost" title="Ajustar à largura" onClick={() => zoomTo(1)} disabled={zoom === 1}>
            <Icon name="fit" size={14} /> Ajustar
          </button>
        </div>
      </div>

      <div
        className={`tl-scroll ${dropAt !== null ? "dropping" : ""} ${tool === "blade" ? "tool-blade" : ""}`}
        ref={scrollRef}
        onPointerMove={(e) => {
          if (tool === "blade") setBladeAt(bladeTime(e.clientX));
        }}
        onPointerLeave={() => setBladeAt(null)}
        onContextMenu={openContextMenu}
        onScroll={closeCtxMenu}
        onDragOver={(e) => {
          const types = Array.from(e.dataTransfer.types);
          const isAsset = types.includes(ASSET_DRAG_TYPE);
          if (!isAsset && !types.includes("Files")) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setDropAt(timeAt(e.clientX));
          if (isAsset) {
            const kind = types.find((t) => t.startsWith(ASSET_KIND_PREFIX))?.slice(ASSET_KIND_PREFIX.length);
            setDropTrack(kind ? libraryDropTarget(kind) : null);
          } else {
            const item = e.dataTransfer.items[0];
            const kind = item ? mediaKindOf("", item.type) : null;
            setDropTrack(kind ? dropTarget(kind, trackAt(e.target), null) : null);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) {
            setDropAt(null);
            setDropTrack(null);
          }
        }}
        onDrop={(e) => {
          setDropAt(null);
          setDropTrack(null);
          if (e.dataTransfer.files.length > 0) {
            e.preventDefault();
            onDropFiles(Array.from(e.dataTransfer.files), timeAt(e.clientX), trackAt(e.target));
            return;
          }
          const raw = e.dataTransfer.getData(ASSET_DRAG_TYPE);
          if (!raw) return;
          e.preventDefault();
          try {
            onDropAsset(JSON.parse(raw) as Asset, timeAt(e.clientX));
          } catch {
            // payload inválido: ignora
          }
        }}
      >
        <div
          className="tl-grid"
          ref={gridRef}
          onPointerDownCapture={(e) => {
            const el = modifierTarget(e);
            if (el) onMultiSelect(toggleInSelection(multiSelection, el.dataset.sel!));
          }}
          // o clique que vem depois não abre o item (a legenda seleciona no click)
          onClickCapture={(e) => void modifierTarget(e)}
          style={{
            gridTemplateColumns: `${HEAD_W}px ${contentW}px`,
            gridTemplateRows: [
              ROW.ruler,
              // a trilha de efeitos de vídeo vem logo abaixo do vídeo, onde quer que ele esteja
              ...recipe.layerOrder.flatMap((l) =>
                l === "video"
                  ? [laneHeight(l), ROW.effect]
                  : l === "overlays"
                    ? [ROW.overlay * textRows, laneHeight(l)] // Textos logo acima dos Overlays de mídia
                    : [laneHeight(l)]
              ),
              ROW.clipAudio,
              ROW.voice * voiceRows,
              ROW.music,
              ROW.sfx * sfxRows,
            ]
              .map((h) => `${h}px`)
              .join(" "),
          }}
        >
          {/* régua */}
          <div className="tl-head ruler-head">tempo</div>
          <div className="tl-ruler" ref={rulerRef} onPointerDown={startScrub}>
            {ticks}
          </div>

          {recipe.layerOrder.map((layer) => (
            <React.Fragment key={layer}>{visualLanes[layer]}</React.Fragment>
          ))}

          {/* áudio do vídeo: mesmos trechos da trilha de vídeo (cortar um corta o outro) */}
          {head("trk-video-audio", "Áudio do vídeo", recipe.audio.useMono ? "mono" : recipe.audio.useEnhanced ? "tratado" : "")}
          <div className={`tl-lane ${laneDrop("videoAudio")} ${segDrag ? "reordering" : ""}`} data-track="videoAudio" onPointerDown={laneDown}>
            {segSlot}
            {segments.map((seg, i) => {
              const width = (seg.sourceEnd - seg.sourceStart) * pxPerSec;
              return (
                <div
                  key={seg.id}
                  data-sel={`segment:${seg.id}`}
                  className={`clip clip-audio ${seg.muted ? "muted" : ""} ${selectedSegment === seg.id ? "selected" : ""} ${draggingSeg === seg.id ? "dragging" : ""} ${inMulti(`segment:${seg.id}`)}`}
                  style={{ left: segDrag?.id === seg.id ? segDrag.left : segmentPositions[i] * pxPerSec, width }}
                  title={`${seg.muted ? "Sem som (extraído ou desligado) · " : ""}Áudio de ${sourceLabel(seg.sourceId)} · ${seg.sourceStart.toFixed(2)}s → ${seg.sourceEnd.toFixed(2)}s (bruto)`}
                  onPointerDown={(e) => segmentPointerDown(e, seg)}
                >
                  {waveforms?.[seg.sourceId] && (
                    <WaveCanvas
                      waveform={waveforms[seg.sourceId]}
                      sourceStart={seg.sourceStart}
                      sourceEnd={seg.sourceEnd}
                      width={width}
                      height={ROW.clipAudio - 10}
                    />
                  )}
                  {/* trecho mudo (som extraído) não tem volume para ajustar: religa no painel do trecho */}
                  <VolumeLine
                    volume={seg.volume ?? 1}
                    disabled={tool === "blade" || seg.muted === true}
                    onStart={() => onSelectSegment(seg.id)}
                    onChange={(volume) =>
                      setSegments(segments.map((s) => (s.id === seg.id ? { ...s, volume: volume === 1 ? null : volume } : s)))
                    }
                  />
                  <div className="handle handle-l" onPointerDown={(e) => startEdgeDrag(e, i, "start")} />
                  <div className="handle handle-r" onPointerDown={(e) => startEdgeDrag(e, i, "end")} />
                </div>
              );
            })}
          </div>

          {/* narração, música e efeitos: clipes soltos no tempo do vídeo final */}
          {head("trk-voice", "Narração", voiceClips.length || "")}
          <div className="tl-lane alt" data-track="voice" onPointerDown={laneDown}>
            {voiceClips.length === 0 && <span className="lane-empty">Gere uma narração na aba Narração</span>}
            {voiceClips.map(renderAudioClip)}
          </div>

          {head(
            "trk-audio",
            "Música",
            recipe.audio.narration ? "+ narração" : musicClips.length || ""
          )}
          <div className={`tl-lane ${laneDrop("music")}`} data-track="music" onPointerDown={laneDown}>
            {musicClips.length === 0 && (
              <span className="lane-empty">Arraste uma música da Biblioteca para cá</span>
            )}
            {musicClips.map(renderAudioClip)}
          </div>

          {head("trk-sfx", "Efeitos", sfxClips.length || "")}
          <div className={`tl-lane alt ${laneDrop("sfx")}`} data-track="sfx" onPointerDown={laneDown}>
            {sfxClips.length === 0 && <span className="lane-empty">Arraste efeitos sonoros para cá</span>}
            {sfxClips.map(renderAudioClip)}
          </div>

          {marquee && (
            <div className="tl-marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }} />
          )}

          {/* playhead: camada sobre todas as trilhas, abaixo dos cabeçalhos */}
          <div className="tl-ph-layer">
            <div className="tl-playhead" style={{ left: clamp(playheadSeconds, 0, duration) * pxPerSec }}>
              <span className="tl-playhead-head" />
              {/* a linha inteira também arrasta (na lâmina o clique é corte) */}
              {tool !== "blade" && (
                <span className="tl-playhead-grip" onPointerDown={(e) => startScrub(e, true)} />
              )}
            </div>
            {dropAt !== null && <div className="tl-drop" style={{ left: dropAt * pxPerSec }} />}
            {tool === "blade" && bladeAt !== null && (
              <div className="tl-blade" style={{ left: bladeAt * pxPerSec }} />
            )}
          </div>
        </div>
      </div>
      {ctxMenu && renderContextMenu(ctxMenu)}
    </div>
  );
};
