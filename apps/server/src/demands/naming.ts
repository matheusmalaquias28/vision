import { str } from "./warPayload";
import type { Client, Demand } from "./types";

/**
 * Padrão de nomes da Scale (T04 do Scale Brain): cada vídeo é uma peça com
 * código próprio (V00125), e o arquivo entregue se chama
 * CLIENTE_PECA_FORMATO.mp4, ex.: C0412_V00125_9x16.mp4. O código do cliente
 * (C0412) é criado pelo War e chega na demanda (clientCodigo / cliente.codigo).
 */

export const PIECE_CODE = /^V[0-9]{5,}$/;
export const CLIENT_CODE = /^C[0-9]{4,}$/;

export const formatPieceCode = (n: number) => `V${String(n).padStart(5, "0")}`;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

/** Código curto do cliente vindo do War; null se ainda não veio ou está fora do padrão */
export function clientCodeOf(demand: Pick<Demand, "raw">, client?: Pick<Client, "raw"> | null): string | null {
  const raw = isObj(demand.raw) ? demand.raw : {};
  const cliente = isObj(raw.cliente) ? raw.cliente : {};
  const clientRaw = client && isObj(client.raw) ? client.raw : {};
  const code = (str(raw.clientCodigo) ?? str(cliente.codigo) ?? str(clientRaw.codigo))?.toUpperCase() ?? null;
  return code && CLIENT_CODE.test(code) ? code : null;
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/** Formato do padrão de nomes a partir do tamanho do render: 1080x1920 → 9x16 */
export function formatOf(width: number, height: number): string {
  if (!(width > 0 && height > 0)) return "9x16";
  const g = gcd(Math.round(width), Math.round(height));
  const ratio = `${Math.round(width) / g}x${Math.round(height) / g}`;
  // 1,91:1 do feed horizontal não reduz para números pequenos
  return Math.abs(width / height - 1.91) < 0.01 ? "191x1" : ratio;
}

const clean = (s: string) => s.replace(/[\\/:*?"<>|]+/g, " ").trim();
const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * Nome do arquivo entregue. Com os dois códigos: C0412_V00125_9x16.mp4. Sem
 * algum deles (cliente sem código no War, banco sem a coluna nova), cai no
 * nome antigo "Título da demanda 01.mp4" para a entrega nunca travar.
 */
export function deliveryFileName(params: {
  demand: Pick<Demand, "title" | "clientName" | "raw">;
  index: number;
  pieceCode: string | null | undefined;
  format: string;
  client?: Pick<Client, "raw"> | null;
}): string {
  const clientCode = clientCodeOf(params.demand, params.client);
  if (clientCode && params.pieceCode && PIECE_CODE.test(params.pieceCode)) {
    return `${clientCode}_${params.pieceCode}_${params.format}.mp4`;
  }
  const title = clean(params.demand.title || params.demand.clientName);
  return `${title} ${pad2(params.index)}.mp4`;
}
