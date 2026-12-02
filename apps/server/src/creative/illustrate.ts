import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ILLUSTRATION_SIZE, ILLUSTRATION_STYLE_VERSION, illustrationPrompt } from "@vision/recipe";
import { fromRecipePath, projectDir, toRecipePath } from "../paths";

/**
 * Gera a imagem de um motion "Ilustração" na API de imagens da OpenAI
 * (gpt-image-2), sempre 1:1 em 1K (1024×1024), com o estilo fixo de
 * `illustrationPrompt`. A resposta já traz a imagem (base64), gravada nos
 * assets do projeto; fica em cache por assunto: a mesma descrição não gasta
 * crédito de novo, a menos que o operador peça outra ("fresh").
 */

const API = "https://api.openai.com/v1/images/generations";
/** ILLUSTRATION_MODEL no .env troca o modelo */
export const illustrationModel = () => process.env.ILLUSTRATION_MODEL?.trim() || "gpt-image-2";
/** ILLUSTRATION_QUALITY (low|medium|high) no .env troca a qualidade (e o custo) */
const illustrationQuality = () => process.env.ILLUSTRATION_QUALITY?.trim() || "medium";
/** Teto de gerações por projeto (inclui "gerar outra" e as apagadas): trava contra gasto descontrolado */
export const MAX_GENERATIONS_PER_PROJECT = 12;
/** ILLUSTRATION_MAX_PER_PROJECT no .env muda o teto (MAGNIFIC_MAX_PER_PROJECT, nome antigo, ainda vale) */
export const maxGenerations = () =>
  Number(process.env.ILLUSTRATION_MAX_PER_PROJECT) || Number(process.env.MAGNIFIC_MAX_PER_PROJECT) || MAX_GENERATIONS_PER_PROJECT;
const TIMEOUT_MS = 180_000;

/** Gerações em andamento por projeto (contam no teto enquanto não terminam) */
const inflight = new Map<string, number>();

interface IndexEntry {
  hash: string;
  subject: string;
  file: string;
  /** Modelo que gerou (entradas antigas da Magnific têm taskId) */
  model?: string;
  taskId?: string;
  createdAt: string;
  /** Apagada no painel: o arquivo some, mas a geração continua contando no teto */
  deletedAt?: string;
}

const indexPath = (projectId: string) => path.join(projectDir(projectId), "illustrations.json");

function readIndex(projectId: string): IndexEntry[] {
  try {
    return JSON.parse(fs.readFileSync(indexPath(projectId), "utf8")) as IndexEntry[];
  } catch {
    return [];
  }
}

function writeIndex(projectId: string, entries: IndexEntry[]): void {
  // Node grava sem BOM (o bundler do Remotion quebra com BOM em JSON)
  fs.writeFileSync(indexPath(projectId), JSON.stringify(entries, null, 2));
}

export function illustrationsEnabled(): boolean {
  return Boolean(process.env.OPENAI_API_KEY?.trim());
}

function apiKey(): string {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key) throw new Error("OPENAI_API_KEY ausente no .env: a geração de ilustrações está desligada");
  return key;
}

async function requestImage(prompt: string, fetchImpl: typeof fetch): Promise<Buffer> {
  const body = JSON.stringify({
    model: illustrationModel(),
    prompt,
    size: ILLUSTRATION_SIZE,
    quality: illustrationQuality(),
    output_format: "jpeg",
    n: 1,
  });
  // 429/5xx (limite ou sobrecarga): duas novas tentativas com espera crescente
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(API, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey()}`, "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if ((err as Error)?.name === "TimeoutError") throw new Error("a OpenAI demorou demais para gerar a imagem (3 min)");
      throw err;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    const json: any = await res.json().catch(() => ({}));
    const error = json?.error;
    if (res.status === 401) throw new Error("a OpenAI recusou a chave (OPENAI_API_KEY)");
    if (error?.code === "moderation_blocked") {
      throw new Error("a OpenAI recusou a descrição pela moderação (tente outra descrição)");
    }
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${error?.message ?? res.statusText}`);
    const b64: string | undefined = json?.data?.[0]?.b64_json;
    if (!b64) throw new Error("a OpenAI não devolveu a imagem (tente outra descrição)");
    return Buffer.from(b64, "base64");
  }
}

export interface IllustrationResult {
  /** Caminho na receita (assets do projeto) */
  file: string;
  cached: boolean;
  seconds: number;
}

export async function generateIllustration(
  projectId: string,
  subject: string,
  opts: { fresh?: boolean; fetchImpl?: typeof fetch } = {}
): Promise<IllustrationResult> {
  const t0 = Date.now();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const prompt = illustrationPrompt(subject);
  const model = illustrationModel();
  // o modelo entra no hash: imagem de outro modelo (Magnific antiga) não é reaproveitada
  const hash = crypto
    .createHash("sha1")
    .update(`${ILLUSTRATION_STYLE_VERSION}|${model}|${ILLUSTRATION_SIZE}|${prompt}`)
    .digest("hex")
    .slice(0, 12);
  const index = readIndex(projectId);

  // mesma descrição já gerada: reaproveita (sem crédito), salvo se pediu outra
  if (!opts.fresh) {
    const hit = [...index].reverse().find((e) => e.hash === hash && !e.deletedAt && fs.existsSync(fromRecipePath(e.file)));
    if (hit) return { file: hit.file, cached: true, seconds: 0 };
  }
  if (index.length + (inflight.get(projectId) ?? 0) >= maxGenerations()) {
    throw new Error(`limite de ${maxGenerations()} imagens geradas neste projeto (ILLUSTRATION_MAX_PER_PROJECT)`);
  }
  inflight.set(projectId, (inflight.get(projectId) ?? 0) + 1);
  try {
    const image = await requestImage(prompt, fetchImpl);
    const name = `illus-${hash}${opts.fresh ? `-${Date.now().toString(36)}` : ""}.jpg`;
    const abs = path.join(projectDir(projectId), "assets", name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, image);

    const file = toRecipePath(abs);
    // relê o índice: outra geração do mesmo projeto pode ter terminado no meio
    writeIndex(projectId, [...readIndex(projectId), { hash, subject, file, model, createdAt: new Date().toISOString() }]);
    return { file, cached: false, seconds: Math.round((Date.now() - t0) / 100) / 10 };
  } finally {
    inflight.set(projectId, (inflight.get(projectId) ?? 1) - 1);
  }
}

export interface IllustrationItem {
  file: string;
  subject: string;
  createdAt: string;
}

/** Imagens geradas no projeto (mais nova primeiro) e quanto do teto já foi usado */
export function listIllustrations(projectId: string): { items: IllustrationItem[]; generated: number; limit: number } {
  const index = readIndex(projectId);
  const items = index
    .filter((e) => !e.deletedAt && fs.existsSync(fromRecipePath(e.file)))
    .map(({ file, subject, createdAt }) => ({ file, subject, createdAt }))
    .reverse();
  return { items, generated: index.length, limit: maxGenerations() };
}

/** Apaga uma imagem que nenhum motion da receita salva usa (a geração segue contando no teto) */
export function deleteIllustration(projectId: string, file: string, usedFiles: Set<string>): void {
  const index = readIndex(projectId);
  const entry = index.find((e) => e.file === file && !e.deletedAt);
  if (!entry) throw new Error("imagem não encontrada neste projeto");
  if (usedFiles.has(file)) throw new Error("imagem em uso numa ilustração: remova o motion antes");
  fs.rmSync(fromRecipePath(file), { force: true });
  writeIndex(
    projectId,
    index.map((e) => (e === entry ? { ...e, deletedAt: new Date().toISOString() } : e))
  );
}
