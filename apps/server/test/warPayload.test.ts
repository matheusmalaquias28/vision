import { describe, expect, it } from "vitest";
import { demandFromPayload, mergeRaw, payloadHasClient } from "../src/demands/warPayload";
import { videoLinksFrom } from "../src/demands/autoEditRules";

const NOW = "2026-12-10T12:00:00.000Z";
const client = { id: "10947363401", name: "Novoto App", instagram: "@novoto_app" };

const full = {
  id: "d1",
  tipo: "video",
  status: "Aguardando Definição de Data",
  titulo: "Novoto Premium v2",
  clientId: "10947363401",
  clientName: "Novoto App",
  prioridade: "⚠️ Urgente",
  gestor: "Jeferson Oliveira",
  solicitante: "Jeferson",
  webdesigner: "Gustavo Felizardo",
  squad: "Alcateia",
  categoria: "Ativo",
  dueDate: "2026-12-12T12:00:00.000Z",
  driveEditados: "https://drive/editados",
  driveMateriais: "",
  briefingDescricao: "Legendas dinâmicas e música",
  briefingTexto: "Título: Novoto Premium v2",
  quantidadeVideos: 1,
  videos: [{ numero: 1, titulo: "Vídeo 1", driveClipes: "https://drive/clipes" }],
  briefing: { titulo: "Novoto Premium v2", quantidadeVideos: 1, briefing: "Legendas dinâmicas e música" },
  statusPermitidos: ["Em Fila", "Fazendo"],
  callback: { url: "https://war/status" },
  createdAt: "2026-12-07T22:30:59.791Z",
};

describe("demandFromPayload", () => {
  const base = demandFromPayload(null, full, client, NOW);

  it("lê a demanda completa", () => {
    expect(base).toMatchObject({
      title: "Novoto Premium v2",
      clientId: "10947363401",
      priority: "⚠️ Urgente",
      gestor: "Jeferson Oliveira",
      editor: "Gustavo Felizardo",
      dueDate: "2026-12-12T12:00:00.000Z",
      driveMateriais: null,
      briefing: "Legendas dinâmicas e música",
      callbackUrl: "https://war/status",
    });
  });

  it("payload só com status não apaga o conteúdo nem os links de clipes", () => {
    const partial = { id: "d1", tipo: "video", status: "Em Fila", clientName: "Novoto App" };
    const d = demandFromPayload(base, partial, null, NOW);
    expect(d.status).toBe("Em Fila");
    expect(d).toMatchObject({
      title: base.title,
      clientId: base.clientId,
      priority: base.priority,
      gestor: base.gestor,
      solicitante: base.solicitante,
      editor: base.editor,
      squad: base.squad,
      categoria: base.categoria,
      dueDate: base.dueDate,
      driveEditados: base.driveEditados,
      briefing: base.briefing,
      briefingText: base.briefingText,
      instagram: base.instagram,
      callbackUrl: base.callbackUrl,
      createdAt: base.createdAt,
    });
    expect(videoLinksFrom(d.raw, d.videoCount)).toEqual(["https://drive/clipes"]);
  });

  it("campo presente vale, inclusive vazio (prazo removido no War)", () => {
    const d = demandFromPayload(base, { ...full, dueDate: "", gestor: "Outra Pessoa" }, client, NOW);
    expect(d.dueDate).toBeNull();
    expect(d.gestor).toBe("Outra Pessoa");
  });

  it("título e briefing vazios não apagam o que existe", () => {
    const d = demandFromPayload(base, { id: "d1", tipo: "video", titulo: "", briefingDescricao: "" }, null, NOW);
    expect(d.title).toBe(base.title);
    expect(d.briefing).toBe(base.briefing);
  });

  it("esqueleto criado por status é completado quando a demanda chega", () => {
    const skeleton = demandFromPayload(
      null,
      { id: "d1", tipo: "video", status: "Em Fila", clientName: "Novoto App" },
      { id: "nome:novoto-app", name: "Novoto App", instagram: null },
      NOW
    );
    expect(skeleton.title).toBe("");
    // o completo chega depois com o status antigo de criação: o status vem do payload
    const d = demandFromPayload(skeleton, { ...full, status: "Em Fila" }, client, NOW);
    expect(d.title).toBe("Novoto Premium v2");
    expect(d.clientId).toBe("10947363401");
    expect(videoLinksFrom(d.raw, d.videoCount)).toEqual(["https://drive/clipes"]);
  });
});

describe("mergeRaw / payloadHasClient", () => {
  it("mescla o briefing interno por chave", () => {
    const merged = mergeRaw({ a: 1, briefing: { x: 1, y: 2 } }, { b: 2, briefing: { y: 3 } });
    expect(merged).toEqual({ a: 1, b: 2, briefing: { x: 1, y: 3 } });
  });

  it("só considera cliente com id do War ou objeto cliente", () => {
    expect(payloadHasClient({ clientName: "X" })).toBe(false);
    expect(payloadHasClient({ clientId: "123" })).toBe(true);
    expect(payloadHasClient({ cliente: { name: "X" } })).toBe(true);
  });
});
