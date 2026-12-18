import { isTakeSettings, type TakeSettings } from "@vision/recipe";

/**
 * Ajustes de take copiados (enquadramento, cor, volume, entrada/saída). Ficam
 * no localStorage: colar funciona em outro trecho, em outro projeto e em outra
 * aba do editor.
 */
const KEY = "vision.takeSettings";
const EVENT = "vision:take-settings";

export function readTakeSettings(): TakeSettings | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return isTakeSettings(v) ? v : null;
  } catch {
    return null;
  }
}

export function writeTakeSettings(settings: TakeSettings): void {
  localStorage.setItem(KEY, JSON.stringify(settings));
  window.dispatchEvent(new Event(EVENT));
}

/** Re-renderiza quando algo é copiado (nesta aba ou em outra) */
export function onTakeSettingsChange(cb: () => void): () => void {
  const storage = (e: StorageEvent) => e.key === KEY && cb();
  window.addEventListener(EVENT, cb);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(EVENT, cb);
    window.removeEventListener("storage", storage);
  };
}
