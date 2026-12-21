import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeCancelSignal, renderMedia, selectComposition, type ChromiumOptions, type X264Preset } from "@remotion/renderer";
import { ensureTransitionSfx, recipeMediaFiles, type Recipe } from "@vision/recipe";
import { loadCatalog } from "../library/catalog";
import { projectDir } from "../paths";
import { freeTempBytes, getServeUrl, MIN_FREE_BYTES, syncBundleMedia } from "./bundle";
import { ensureWorkingSources } from "../pipeline/normalize";
import { saveRecipe } from "../project";

const COMPOSITION_ID = "Vision";

/**
 * Abas do Chrome em paralelo: núcleos, até 8. Na VPS (4 vCPU) o ganho é
 * pequeno: um Chrome só tira a foto de um quadro por vez (navegador e
 * compositor dele), então mais abas param nessa fila — 2 Chromes em paralelo,
 * medido, também não ganharam. No Windows (16 threads) o padrão do Remotion
 * (metade) deixava CPU parada. RENDER_CONCURRENCY troca (ex.: pouca RAM).
 */
export function renderConcurrency(): number {
  const cpus = os.availableParallelism();
  const env = Number(process.env.RENDER_CONCURRENCY);
  if (Number.isInteger(env) && env > 0) return Math.min(env, cpus);
  return Math.min(8, cpus);
}

/**
 * Preset do x264 (CRF 18 do Remotion em todos). O "medium" padrão comia ~1 dos
 * 4 núcleos da VPS que o Chrome precisa; "veryfast" usa um terço disso:
 * −27% de tempo lá, imagem igual (SSIM 0,994, PSNR 47 dB) e arquivo até menor.
 * RENDER_X264_PRESET troca ("default" = padrão do Remotion).
 */
export function renderX264Preset(): X264Preset | null {
  const env = process.env.RENDER_X264_PRESET;
  if (env === "default") return null;
  return (env as X264Preset) || "veryfast";
}

/**
 * Como o Chrome desenha. Windows (máquina com placa de vídeo): "angle" usa a
 * GPU, 20–27% mais rápido com a mesma imagem (medido: PSNR 44 dB, mesma luma).
 * VPS sem GPU fica no padrão do Remotion. RENDER_GL troca (angle, swangle,
 * swiftshader, egl, vulkan, angle-egl; "default" = padrão do Remotion).
 */
export function renderGl(): ChromiumOptions["gl"] {
  const env = process.env.RENDER_GL;
  if (env === "default") return null;
  if (env) return env as ChromiumOptions["gl"];
  return process.platform === "win32" ? "angle" : null;
}

/**
 * Limite do Remotion para o Chrome abrir a página e para cada delayRender
 * (padrão dele: 30 s). Na VPS a máquina chegou a travar por instantes (host do
 * provedor) e o render caía com "Timed out after 30000ms while setting up the
 * headless browser" mesmo com o projeto bom. RENDER_TIMEOUT_MS troca.
 */
export function renderTimeoutMs(): number {
  const env = Number(process.env.RENDER_TIMEOUT_MS);
  if (Number.isFinite(env) && env >= 10_000) return Math.round(env);
  return 90_000;
}

/** Falha do Chrome ao abrir (não do projeto): vale tentar de novo */
export function isBrowserSetupError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /while setting up the headless browser/i.test(msg);
}

export const BROWSER_SETUP_MESSAGE =
  "O navegador do render não abriu a tempo (servidor sobrecarregado ou travado por um instante). Tente renderizar de novo em alguns minutos.";

/**
 * Roda `fn` e, se o Chrome não abriu a tempo, espera e tenta de novo (uma vez,
 * por padrão). Erro do projeto (mídia faltando, receita inválida) sai na hora.
 * Esgotadas as tentativas, a falha do Chrome vira mensagem em português.
 */
export async function withBrowserRetry<T>(
  fn: () => Promise<T>,
  {
    attempts = 2,
    waitMs = 5000,
    onRetry,
  }: { attempts?: number; waitMs?: number; onRetry?: (attempt: number, err: unknown) => void } = {}
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isBrowserSetupError(err)) throw err;
      if (attempt >= attempts) throw new Error(BROWSER_SETUP_MESSAGE, { cause: err });
      onRetry?.(attempt, err);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

export interface RenderResult {
  outputPath: string;
}

export async function renderRecipe(
  recipe: Recipe,
  onProgress?: (fraction: number) => void,
  /** Cancelar: o render para e rejeita */
  signal?: AbortSignal
): Promise<RenderResult> {
  // folga de disco: sem ela o render falha no meio (ENOSPC) e deixa lixo para trás
  const free = freeTempBytes();
  if (free !== null && free < MIN_FREE_BYTES) {
    throw new Error(
      `pouco espaço em disco para renderizar (${(free / 1024 ** 3).toFixed(1)} GB livres, mínimo ${(MIN_FREE_BYTES / 1024 ** 3).toFixed(0)} GB): rode a limpeza (npm run cli -- retention) ou libere espaço`
    );
  }
  // projeto criado antes da conversão na entrada: arquivo de câmera é lido mais
  // escuro pelo render do que pelo navegador; converte antes (uma vez só)
  const ensured = await ensureWorkingSources(recipe, (msg) => console.log(`[render ${recipe.projectId}] ${msg}`));
  if (ensured.changed) saveRecipe(ensured.recipe);
  signal?.throwIfAborted();
  recipe = ensured.recipe;
  // toda transição vai com som (projeto salvo sem ele, biblioteca vazia na hora de aceitar...)
  const withSfx = ensureTransitionSfx(recipe, loadCatalog().assets);
  if (withSfx !== recipe) {
    saveRecipe(withSfx);
    recipe = withSfx;
  }

  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
    .slice(0, 19);
  const outputPath = path.join(
    projectDir(recipe.projectId),
    "renders",
    `render-${timestamp}.mp4`
  );
  try {
    await renderToFile(recipe, outputPath, onProgress, signal);
    // cancelado no último instante: vale o cancelamento
    signal?.throwIfAborted();
  } catch (err) {
    // vídeo pela metade não pode ficar: o envio ao Drive pega o render mais recente da pasta
    try {
      fs.rmSync(outputPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (e) {
      console.warn(`[render ${recipe.projectId}] não deu para apagar o arquivo incompleto ${outputPath}:`, e);
    }
    throw err;
  }
  return { outputPath };
}

/** Só o render da receita como está (sem preparar fontes nem gravar a receita) */
export async function renderToFile(
  recipe: Recipe,
  outputPath: string,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal
): Promise<void> {
  // um bundle por processo (não copia a mídia de novo a cada render)
  const serveUrl = await getServeUrl();
  // Windows: o bundle é uma cópia de media/ da hora em que nasceu; leva o que é novo
  const synced = syncBundleMedia(serveUrl, recipeMediaFiles(recipe));
  if (synced > 0) console.log(`[render ${recipe.projectId}] ${synced} arquivo(s) novo(s) copiado(s) para o bundle`);

  const inputProps = { recipe };
  const chromiumOptions: ChromiumOptions = { gl: renderGl() };
  const timeoutInMilliseconds = renderTimeoutMs();
  const { cancelSignal, cancel } = makeCancelSignal();
  signal?.addEventListener("abort", cancel, { once: true });

  await withBrowserRetry(
    async () => {
      signal?.throwIfAborted();
      const composition = await selectComposition({
        serveUrl,
        id: COMPOSITION_ID,
        inputProps,
        chromiumOptions,
        timeoutInMilliseconds,
      });
      signal?.throwIfAborted();
      await renderMedia({
        composition,
        serveUrl,
        codec: "h264",
        outputLocation: outputPath,
        inputProps,
        concurrency: renderConcurrency(),
        x264Preset: renderX264Preset(),
        chromiumOptions,
        timeoutInMilliseconds,
        cancelSignal,
        onProgress: ({ progress }) => onProgress?.(progress),
      });
    },
    {
      onRetry: (attempt, err) => {
        console.warn(
          `[render ${recipe.projectId}] navegador não abriu a tempo (tentativa ${attempt}), tentando de novo:`,
          err instanceof Error ? err.message.split("\n")[0] : err
        );
        onProgress?.(0);
      },
    }
  );
}
