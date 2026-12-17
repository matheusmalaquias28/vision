import { afterEach, describe, expect, it, vi } from "vitest";
import { clientCodeOf, deliveryFileName, formatOf, formatPieceCode } from "../src/demands/naming";
import { pieceEvent, sendToBrain } from "../src/demands/brain";
import type { Client, Demand, DemandVideo } from "../src/demands/types";

const demand = {
  id: "d1",
  clientId: "10947363401",
  clientName: "Novoto App",
  title: "Novoto Premium",
  warCreatedAt: "2026-12-10T12:00:00.000Z",
  createdAt: "2026-12-10T12:00:05.000Z",
  raw: { clientCodigo: "c0412" },
} as unknown as Demand;

const video: DemandVideo = {
  demandId: "d1",
  index: 2,
  codigo: "V00125",
  projectId: "p1",
  driveFileId: "f1",
  driveFileUrl: "https://drive/f1",
  deliveredAt: "2026-12-11T15:00:00.000Z",
  updatedAt: "2026-12-11T15:00:00.000Z",
};

describe("padrão de nomes", () => {
  it("código da peça e formato", () => {
    expect(formatPieceCode(1)).toBe("V00001");
    expect(formatPieceCode(123456)).toBe("V123456");
    expect(formatOf(1080, 1920)).toBe("9x16");
    expect(formatOf(1080, 1350)).toBe("4x5");
    expect(formatOf(1080, 1080)).toBe("1x1");
    expect(formatOf(1920, 1080)).toBe("16x9");
    expect(formatOf(1200, 628)).toBe("191x1");
  });

  it("código do cliente vem da demanda, do objeto cliente ou do cadastro", () => {
    expect(clientCodeOf(demand)).toBe("C0412");
    expect(clientCodeOf({ raw: { cliente: { codigo: "C0007" } } })).toBe("C0007");
    expect(clientCodeOf({ raw: {} }, { raw: { codigo: "C0099" } } as Client)).toBe("C0099");
    expect(clientCodeOf({ raw: { clientCodigo: "412" } })).toBeNull();
  });

  it("nome do arquivo no padrão e volta ao antigo sem os códigos", () => {
    expect(deliveryFileName({ demand, index: 2, pieceCode: "V00125", format: "9x16" })).toBe("C0412_V00125_9x16.mp4");
    expect(deliveryFileName({ demand, index: 2, pieceCode: null, format: "9x16" })).toBe("Novoto Premium 02.mp4");
    expect(deliveryFileName({ demand: { ...demand, raw: {} }, index: 1, pieceCode: "V00125", format: "9x16" })).toBe(
      "Novoto Premium 01.mp4"
    );
  });
});

describe("aviso ao Scale Brain", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("monta o evento da peça entregue", () => {
    const ev = pieceEvent({ demand, video, status: "entregue", at: video.deliveredAt!, format: "9x16" });
    expect(ev).toEqual({
      fonte: "vision",
      tipo: "criativo.atualizado",
      id_evento: "vision-V00125-entregue-2026-12-11T15:00:00.000Z",
      cliente_id: null,
      ocorrido_em: "2026-12-11T15:00:00.000Z",
      dados: {
        codigo: "V00125",
        tipo: "video",
        cliente_war_id: "10947363401",
        cliente_codigo: "C0412",
        demanda_war_id: "d1",
        titulo: "Novoto Premium 02",
        status: "entregue",
        pedido_em: "2026-12-10T12:00:00.000Z",
        entregue_em: "2026-12-11T15:00:00.000Z",
        arquivo_url: "https://drive/f1",
        numero_na_demanda: 2,
        formatos: ["9x16"],
      },
    });
  });

  it("sem código da peça ou sem id do War não há evento", () => {
    expect(pieceEvent({ demand, video: { ...video, codigo: null }, status: "pedido", at: "x" })).toBeNull();
    expect(pieceEvent({ demand: { ...demand, clientId: "nome:novoto" }, video, status: "pedido", at: "x" })).toBeNull();
  });

  it("sem configuração não envia; com configuração manda com a chave; erro não lança", async () => {
    const ev = pieceEvent({ demand, video, status: "pedido", at: "2026-12-10T12:00:00.000Z" });
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    await sendToBrain([ev], fetchMock as unknown as typeof fetch);
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv("BRAIN_INGEST_URL", "https://brain/ingest");
    vi.stubEnv("BRAIN_INGEST_CHAVE", "chave-teste");
    await sendToBrain([ev, null], fetchMock as unknown as typeof fetch);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://brain/ingest");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer chave-teste");
    expect(JSON.parse(String(init.body)).eventos).toHaveLength(1);

    const failing = vi.fn(async () => {
      throw new Error("rede fora");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(sendToBrain([ev], failing as unknown as typeof fetch)).resolves.toBeUndefined();
    warn.mockRestore();
  });
});
