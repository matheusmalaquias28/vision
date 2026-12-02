import fs from "node:fs";
import path from "node:path";
import { interpretBriefing, outputDuration, transcriptWords, type CutPace, type Recipe } from "@vision/recipe";
import { repoRoot } from "../paths";
import { suggestSmartCuts } from "../pipeline/smartCuts";
import { transcribeProject } from "../pipeline/transcribe";
import { illustrationsEnabled } from "./illustrate";
import { suggestIllustrations } from "./illustrationPlanner";
import { planCreative, type CreativeReport } from "./planner";

/**
 * Fast Path "Analisar e aplicar": transcrição (só se ainda não houver) →
 * cortes (pausas, vícios, repetições; retomadas com aiCuts) JÁ APLICADOS e
 * legenda reagrupada → Creative Planner (1 chamada) → 2 imagens geradas da
 * fala. Motions, transições e imagens são planejados sobre o vídeo cortado e
 * entram como sugestão pendente. Meta: ≤ 180 s, sem contar o render do MP4.
 */
export const FAST_PATH_TARGET_MS = 180_000;

/** Imagens geradas junto com a análise (máx. 2; o botão "Sugerir imagens" segue para mais) */
export const AUTO_IMAGES = 2;

export interface FastPathReport {
  stages: { transcribeMs: number; transcribeSkipped: boolean; cutsMs: number; plannerMs: number; imagesMs: number };
  totalMs: number;
  withinTarget: boolean;
  videoSeconds: number;
  /** null = o briefing pediu só legenda (planner não rodou) */
  creative: CreativeReport | null;
  /** null = não rodou (já tinha imagem, sem OPENAI_API_KEY ou desligado) */
  images: { added: number; generated: number; errors: string[] } | null;
  /** Etapas puladas a pedido do briefing ("sem cortes", "só legenda") e o trecho que pediu */
  skipped: { cuts: boolean; creative: boolean; evidence: string[] };
}

export async function analyzeAndApply(
  input: Recipe,
  opts: {
    pace?: CutPace;
    instructions?: string;
    /** Inclui a chamada de IA das retomadas (análise automática, sem pressa) */
    aiCuts?: boolean;
    /** Quantas imagens gerar (padrão AUTO_IMAGES; 0 desliga) */
    images?: number;
    onStage?: (stage: string) => void;
  } = {}
): Promise<{ recipe: Recipe; report: FastPathReport }> {
  const t0 = Date.now();
  let recipe = input;

  // 1. transcrição: reaproveita a existente (não retranscreve sem mudança de áudio)
  const transcribeSkipped = transcriptWords(recipe).length > 0;
  if (!transcribeSkipped) {
    opts.onStage?.("Transcrevendo");
    recipe = await transcribeProject(recipe);
  }
  const t1 = Date.now();
  if (transcriptWords(recipe).length === 0) throw new Error("Nenhuma fala encontrada no vídeo");

  // o briefing manda: "sem cortes" pula os cortes; "só legenda" pula tudo além da legenda
  const brief = interpretBriefing(`${recipe.briefing ?? ""}\n${opts.instructions ?? ""}`);
  const skipped: FastPathReport["skipped"] = { cuts: brief.noCuts, creative: brief.captionsOnly, evidence: brief.evidence };
  if (brief.noCuts || brief.captionsOnly) {
    console.log(
      `Análise ${recipe.projectId}: briefing pede ${brief.captionsOnly ? "só legenda" : "sem cortes"} (${brief.evidence.join("; ")})`
    );
  }

  // 2. cortes determinísticos (a chamada de IA de retomadas fica opcional, no botão Sugerir cortes)
  if (!brief.noCuts) {
    opts.onStage?.("Cortando");
    recipe = await suggestSmartCuts(recipe, { ai: opts.aiCuts ?? false, pace: opts.pace ?? "normal" });
  }
  const t2 = Date.now();

  // 3. a única chamada criativa
  let planned: Awaited<ReturnType<typeof planCreative>> | null = null;
  if (!brief.captionsOnly) {
    opts.onStage?.("Planejando motions");
    planned = await planCreative(recipe, { instructions: opts.instructions });
    recipe = planned.recipe;
  }
  const t3 = Date.now();

  // 4. imagens geradas a partir da fala, pendentes já com a imagem. Só uma vez
  // por projeto (rodar de novo não gasta crédito) e só com a geração de imagens configurada
  let images: FastPathReport["images"] = null;
  const wantImages = brief.captionsOnly ? 0 : (opts.images ?? AUTO_IMAGES);
  if (wantImages > 0 && illustrationsEnabled() && !recipe.motions.some((m) => m.kind === "illustration")) {
    opts.onStage?.("Gerando imagens");
    try {
      const ill = await suggestIllustrations(recipe, { instructions: opts.instructions, max: wantImages });
      recipe = ill.recipe;
      const rejected = ill.report.rejected.map((r) => r.reason);
      images = { added: ill.report.added, generated: ill.report.images, errors: [...ill.report.errors, ...(ill.report.added === 0 ? rejected : [])] };
      // sem isso, imagem recusada passava em silêncio
      console.log(
        `Imagens ${recipe.projectId}: ${ill.report.added}/${ill.report.proposed} entraram, ${ill.report.images} geradas` +
          `${ill.report.displaced ? `, ${ill.report.displaced} sugestão(ões) de motion saíram para elas` : ""}` +
          `${rejected.length ? ` · recusadas: ${rejected.join("; ")}` : ""}${ill.report.errors.length ? ` · erros: ${ill.report.errors.join("; ")}` : ""}`
      );
    } catch (err) {
      // imagem nunca derruba a análise: o operador ainda tem o botão "Sugerir imagens"
      const error = err instanceof Error ? err.message : String(err);
      console.warn(`Imagens automáticas de ${recipe.projectId} falharam:`, error);
      images = { added: 0, generated: 0, errors: [error] };
    }
  }
  const t4 = Date.now();

  const report: FastPathReport = {
    stages: { transcribeMs: t1 - t0, transcribeSkipped, cutsMs: t2 - t1, plannerMs: t3 - t2, imagesMs: t4 - t3 },
    totalMs: t4 - t0,
    withinTarget: t4 - t0 <= FAST_PATH_TARGET_MS,
    videoSeconds: Math.round(outputDuration(recipe.timeline.segments) * 10) / 10,
    creative: planned?.report ?? null,
    images,
    skipped,
  };
  try {
    const file = path.join(repoRoot, "data", "creative-metrics.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(
      file,
      JSON.stringify({
        at: new Date().toISOString(),
        kind: "fast-path",
        projectId: recipe.projectId,
        jobId: planned?.report.jobId ?? null,
        skipped,
        videoSeconds: report.videoSeconds,
        stages: report.stages,
        totalMs: report.totalMs,
        withinTarget: report.withinTarget,
        images: report.images,
      }) + "\n",
      "utf8"
    );
  } catch {
    // métrica nunca derruba a edição
  }
  return { recipe, report };
}
