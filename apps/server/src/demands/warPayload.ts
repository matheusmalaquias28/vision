import { WAR_VIDEO_STATUSES, type Demand, type DemandNote } from "./types";

/**
 * Payload do War → Demand, mesclado com o que o Vision já tem.
 *
 * Regra: o payload só muda o campo que ele TRAZ. Campo ausente (status,
 * nota, reenvio parcial, esqueleto criado por um status) mantém o valor
 * anterior; campo presente vale, inclusive vazio ("" = apagado no War, ex.
 * prazo removido). Título, briefing e quantidade nunca são apagados por
 * vazio. O `raw` é mesclado por chave (o `briefing` interno também), para
 * os links de clipes (`videos`) que a edição automática lê não sumirem.
 */

type Json = Record<string, unknown>;

export const str = (v: unknown): string | null =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : null;

export const iso = (v: unknown): string | null => {
  const s = str(v);
  return s && !Number.isNaN(Date.parse(s)) ? new Date(s).toISOString() : null;
};

const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const has = (o: Json, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** Primeiro valor não vazio entre as fontes presentes; nenhuma presente = anterior */
function field<T>(prev: T, sources: [Json, string][]): string | null | T {
  const present = sources.filter(([o, k]) => has(o, k));
  if (present.length === 0) return prev;
  for (const [o, k] of present) {
    const v = str(o[k]);
    if (v) return v;
  }
  return null;
}

/** O payload identifica o cliente (id do War ou objeto cliente)? */
export function payloadHasClient(body: Json): boolean {
  return !!str(body.clientId) || isObj(body.cliente);
}

/** Junta o raw novo ao anterior por chave (briefing interno também) */
export function mergeRaw(prevRaw: unknown, body: Json): Json {
  if (!isObj(prevRaw)) return body;
  const merged: Json = { ...prevRaw, ...body };
  if (isObj(prevRaw.briefing) && isObj(body.briefing)) merged.briefing = { ...prevRaw.briefing, ...body.briefing };
  return merged;
}

function mergeNotes(local: DemandNote[], incoming: DemandNote[]): DemandNote[] {
  const byId = new Map(local.map((n) => [n.criadoEm, n]));
  for (const n of incoming) byId.set(n.criadoEm, { ...byId.get(n.criadoEm), ...n });
  return [...byId.values()].sort((a, b) => a.criadoEm.localeCompare(b.criadoEm));
}
export { mergeNotes };

export interface PayloadClient {
  id: string;
  name: string;
  instagram: string | null;
}

/**
 * `client` null = o payload não diz o cliente: fica o da demanda anterior.
 */
export function demandFromPayload(
  prev: Demand | null,
  body: Json,
  client: PayloadClient | null,
  now: string
): Demand {
  const id = str(body.id);
  if (!id) throw new Error("payload sem id da demanda");
  const b = isObj(body.briefing) ? body.briefing : {};
  const qty = Number(body.quantidadeVideos ?? b.quantidadeVideos ?? prev?.videoCount ?? 1);
  const callback = isObj(body.callback) ? body.callback : {};

  return {
    id,
    clientId: client?.id ?? prev?.clientId ?? "nome:cliente-sem-nome",
    clientName: str(body.clientName) ?? client?.name ?? prev?.clientName ?? "Cliente sem nome",
    title: str(body.titulo) ?? str(b.titulo) ?? prev?.title ?? "",
    priority: field(prev?.priority ?? null, [[body, "prioridade"], [b, "prioridade"]]),
    videoCount: Number.isFinite(qty) && qty > 0 ? Math.round(qty) : (prev?.videoCount ?? 1),
    driveEditados: field(prev?.driveEditados ?? null, [[body, "driveEditados"], [b, "driveEditados"], [body, "editados"]]),
    driveMateriais: field(prev?.driveMateriais ?? null, [[body, "driveMateriais"], [b, "driveMateriais"]]),
    briefing: str(body.briefingDescricao) ?? str(b.briefing) ?? prev?.briefing ?? "",
    briefingText: str(body.briefingTexto) ?? prev?.briefingText ?? null,
    instagram:
      str(body.instagramCliente) ?? str(b.instagramCliente) ?? client?.instagram ?? prev?.instagram ?? null,
    gestor: field(prev?.gestor ?? null, [[body, "gestor"]]),
    solicitante: field(prev?.solicitante ?? null, [[body, "solicitante"]]),
    editor: field(prev?.editor ?? null, [[body, "webdesigner"]]),
    squad: field(prev?.squad ?? null, [[body, "squad"]]),
    categoria: field(prev?.categoria ?? null, [[body, "categoria"]]),
    status: str(body.status) ?? prev?.status ?? WAR_VIDEO_STATUSES[0],
    dueDate: has(body, "dueDate") ? str(body.dueDate) : (prev?.dueDate ?? null),
    notas: Array.isArray(body.notas)
      ? mergeNotes(prev?.notas ?? [], (body.notas as DemandNote[]).map((n) => ({ ...n, origem: n.origem ?? "war" })))
      : (prev?.notas ?? []),
    statusPermitidos: Array.isArray(body.statusPermitidos)
      ? (body.statusPermitidos as string[])
      : (prev?.statusPermitidos ?? []),
    callbackUrl: str(callback.url) ?? prev?.callbackUrl ?? null,
    warCreatedAt: iso(body.createdAt) ?? prev?.warCreatedAt ?? null,
    warUpdatedAt: iso(body.updatedAt) ?? prev?.warUpdatedAt ?? null,
    statusChangedAt: iso(body.statusChangedAt) ?? prev?.statusChangedAt ?? null,
    syncState: prev?.syncState ?? "ok",
    syncError: prev?.syncError ?? null,
    raw: mergeRaw(prev?.raw, body),
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
  };
}
