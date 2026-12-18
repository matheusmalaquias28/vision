import { foreignProjectFiles, replaceFilePaths, type ClipboardData } from "@vision/recipe";
import { importAssetsApi } from "../api";

/**
 * Itens copiados da timeline (Ctrl+C / menu). Ficam no localStorage: colar
 * funciona em outra aba e em OUTRO projeto. De outro projeto, trechos do vídeo
 * não vão (são os brutos de lá) e os arquivos usados (música, imagem enviada)
 * são copiados para o projeto atual antes de colar (`importAssetsApi`).
 */
const KEY = "vision.timelineClipboard";
const EVENT = "vision:timeline-clipboard";

export interface StoredClipboard {
  projectId: string;
  data: ClipboardData;
}

export function readTimelineClipboard(): StoredClipboard | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return v && typeof v.projectId === "string" && Array.isArray(v.data?.items) ? (v as StoredClipboard) : null;
  } catch {
    return null;
  }
}

export function writeTimelineClipboard(projectId: string, data: ClipboardData): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ projectId, data }));
  } catch {
    // cheio/indisponível: a cópia vale só nesta aba (o editor guarda em memória)
  }
  window.dispatchEvent(new Event(EVENT));
}

export function onTimelineClipboardChange(cb: () => void): () => void {
  const storage = (e: StorageEvent) => e.key === KEY && cb();
  window.addEventListener(EVENT, cb);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(EVENT, cb);
    window.removeEventListener("storage", storage);
  };
}

/** Itens prontos para colar em `projectId` (de outro projeto: sem trechos de vídeo e com os arquivos copiados) */
export async function clipboardFor(projectId: string, stored: StoredClipboard): Promise<{ data: ClipboardData; droppedSegments: number }> {
  if (stored.projectId === projectId) return { data: stored.data, droppedSegments: 0 };
  const items = stored.data.items.filter((i) => i.kind !== "segment");
  const droppedSegments = stored.data.items.length - items.length;
  const files = foreignProjectFiles(items, projectId);
  const map = files.length ? (await importAssetsApi(projectId, files)).map : {};
  return { data: { ...stored.data, items: replaceFilePaths(items, map) }, droppedSegments };
}
