import { clientCodeOf } from "./naming";
import type { Client, Demand, DemandVideo } from "./types";

/**
 * Aviso ao Scale Brain (banco central da Scale) a cada mudança de situação de
 * um vídeo: pedido e entregue. Contrato: evento criativo.atualizado do POST
 * /ingest do Brain. Desligado se faltar BRAIN_INGEST_URL ou BRAIN_INGEST_CHAVE
 * (chave da fonte "vision" no Brain). Nunca derruba o fluxo do Vision: falha
 * só vira aviso no log, e o mesmo id de evento pode ser reenviado sem duplicar.
 */

export type PieceStatus = "pedido" | "em_producao" | "entregue" | "cancelado";

export interface BrainEvent {
  fonte: "vision";
  tipo: "criativo.atualizado";
  id_evento: string;
  cliente_id: null;
  ocorrido_em: string;
  dados: Record<string, unknown>;
}

/** Monta o evento; null quando falta o que o Brain exige (código da peça ou id do cliente no War) */
export function pieceEvent(params: {
  demand: Demand;
  video: DemandVideo;
  status: PieceStatus;
  at: string;
  client?: Client | null;
  format?: string;
}): BrainEvent | null {
  const { demand, video, status, at } = params;
  const warClientId = params.client?.warClientId ?? (demand.clientId.startsWith("nome:") ? null : demand.clientId);
  if (!video.codigo || !warClientId) return null;
  const dados: Record<string, unknown> = {
    codigo: video.codigo,
    tipo: "video",
    cliente_war_id: warClientId,
    demanda_war_id: demand.id,
    titulo: demand.title ? `${demand.title} ${String(video.index).padStart(2, "0")}` : null,
    status,
    pedido_em: demand.warCreatedAt ?? demand.createdAt,
    numero_na_demanda: video.index,
  };
  const clientCode = clientCodeOf(demand, params.client);
  if (clientCode) dados.cliente_codigo = clientCode;
  if (status === "entregue") {
    dados.entregue_em = video.deliveredAt ?? at;
    if (video.driveFileUrl) dados.arquivo_url = video.driveFileUrl;
  }
  if (params.format) dados.formatos = [params.format];
  return {
    fonte: "vision",
    tipo: "criativo.atualizado",
    // pedido acontece uma vez; cada entrega (reenvio após ajuste) é um evento novo
    id_evento: status === "entregue" ? `vision-${video.codigo}-entregue-${dados.entregue_em}` : `vision-${video.codigo}-${status}`,
    cliente_id: null,
    ocorrido_em: at,
    dados,
  };
}

export function brainEnabled() {
  return !!(process.env.BRAIN_INGEST_URL?.trim() && process.env.BRAIN_INGEST_CHAVE?.trim());
}

/** Envia os eventos ao Brain. Sem configuração não faz nada. Nunca lança. */
export async function sendToBrain(events: (BrainEvent | null)[], fetchImpl: typeof fetch = fetch): Promise<void> {
  const eventos = events.filter((e): e is BrainEvent => !!e);
  const url = process.env.BRAIN_INGEST_URL?.trim();
  const chave = process.env.BRAIN_INGEST_CHAVE?.trim();
  if (!eventos.length || !url || !chave) return;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { authorization: `Bearer ${chave}`, "content-type": "application/json" },
      body: JSON.stringify({ eventos }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.warn(`Scale Brain: ${res.status} ${(await res.text()).slice(0, 300)}`);
  } catch (e) {
    console.warn("Scale Brain: envio falhou:", e instanceof Error ? e.message : e);
  }
}
