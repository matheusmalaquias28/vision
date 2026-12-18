import fs from "node:fs";
import path from "node:path";
import express from "express";
import { projectDir, projectsDir, recipePath } from "../paths";
import { loadRecipe, saveRecipe, slugify } from "../project";
import { importForeignFiles, withImportedFiles } from "../assetImport";
import { applyProjectLook, LOOK_PARTS, takeProjectLook, type LookPart } from "@vision/recipe";
import { checkClipUpload, clipUpload, createProjectFromUploads, uploadName } from "../uploads";
import { isAnalyzing, readAnalysis, startAutoAnalysis } from "../creative/autoAnalyze";
import { isRendering } from "../render/queue";
import { authUrl, disconnect, driveStatus, handleCallback, uploadToFolder } from "./drive";
import { AVERAGE_WINDOW_DAYS, buildDayReport, dayOf, shiftDay, type ProjectInfo } from "./dashboard";
import { buildPerformanceReport, MAX_PERIOD_DAYS, performanceDataSince } from "./performance";
import { backfillDueDates, recordWork } from "./tracking";
import { autoEditEnabled, noteProjectWrite, startAutoEditNow, videoItemsOf } from "./autoEdit";
import { getStore } from "./store";
import { deliveryFileName, formatOf } from "./naming";
import { pieceEvent, sendToBrain } from "./brain";
import type { Demand, DemandVideo } from "./types";
import {
  addNote,
  changeStatus,
  checkSecret,
  handleWarWebhook,
  markDemandDeleted,
  resendNote,
  warStatuses,
  webhookSecret,
} from "./war";

export const demandsRouter = express.Router();

type Handler = (req: express.Request, res: express.Response) => Promise<unknown>;
const wrap = (fn: Handler): express.RequestHandler => (req, res, next) => {
  fn(req, res).catch(next);
};

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Formato do vídeo pelo tamanho do render da receita (hoje sempre 9x16) */
function videoFormat(projectId: string | null) {
  try {
    const { width, height } = loadRecipe(projectId ?? "").render;
    return formatOf(width, height);
  } catch {
    return "9x16";
  }
}

/**
 * Nome do arquivo entregue no padrão da Scale: C0412_V00125_9x16.mp4. Sem o
 * código do cliente ou da peça, o nome antigo "Título da demanda 01.mp4".
 */
async function deliveryName(demand: Demand, video: DemandVideo) {
  const client = await getStore().getClient(demand.clientId);
  return deliveryFileName({ demand, client, index: video.index, pieceCode: video.codigo, format: videoFormat(video.projectId) });
}

function withProgress(d: Demand, videos: DemandVideo[]) {
  const mine = videos.filter((v) => v.demandId === d.id);
  // formato novo do War: cada vídeo tem título e pasta de clipes própria
  const items = videoItemsOf(d);
  return {
    ...d,
    raw: undefined,
    // andamento da análise automática de cada vídeo (lido do projeto)
    videos: mine.map((v) => ({
      ...v,
      rawLink: items[v.index - 1]?.link ?? null,
      title: items[v.index - 1]?.title ?? null,
      analysis: v.projectId ? readAnalysis(v.projectId) : null,
    })),
    autoEdit: autoEditEnabled(),
    started: mine.filter((v) => v.projectId).length,
    delivered: mine.filter((v) => v.deliveredAt).length,
  };
}

/** Data de referência para "demandas do mês": criação no War */
const refDate = (d: Demand) => d.warCreatedAt ?? d.createdAt;

function clientStats(demands: Demand[], statuses: string[]) {
  const now = new Date();
  const thisMonth = demands.filter((d) => {
    const t = new Date(refDate(d));
    return t.getFullYear() === now.getFullYear() && t.getMonth() === now.getMonth();
  });
  const finalStatus = statuses.at(-1);
  return {
    total: demands.length,
    month: thisMonth.length,
    open: demands.filter((d) => d.status !== finalStatus).length,
    videos: demands.reduce((a, d) => a + d.videoCount, 0),
  };
}

// ─── Webhook do War ──────────────────────────────────────────────────

demandsRouter.post(
  "/api/webhooks/war",
  wrap(async (req, res) => {
    if (!webhookSecret()) {
      res.status(503).json({ error: "DEMANDAS_WEBHOOK_SECRET não configurado no Vision" });
      return;
    }
    if (!checkSecret(req.headers)) {
      res.status(401).json({ error: "Não autorizado" });
      return;
    }
    res.json({ ok: true, ...(await handleWarWebhook(req.body)) });
  })
);

// ─── Demandas ────────────────────────────────────────────────────────

demandsRouter.get(
  "/api/demands",
  wrap(async (_req, res) => {
    const store = getStore();
    const [demands, videos, statuses] = await Promise.all([
      store.listDemands(),
      store.listVideos(),
      warStatuses(),
    ]);
    // status que existem em demandas mas sumiram da lista do War continuam visíveis
    const columns = [...statuses];
    for (const d of demands) if (!columns.includes(d.status)) columns.push(d.status);
    res.json({ statuses: columns, demands: demands.map((d) => withProgress(d, videos)) });
  })
);

// ─── Painel do dia (só superadmin) ───────────────────────────────────

/** Projetos do disco: quando a edição começou e se a análise da IA falhou */
function projectInfos(): ProjectInfo[] {
  if (!fs.existsSync(projectsDir)) return [];
  const out: ProjectInfo[] = [];
  for (const id of fs.readdirSync(projectsDir)) {
    try {
      // só o createdAt: ler a receita inteira (zod + migração) de cada projeto é caro
      const { createdAt } = JSON.parse(fs.readFileSync(recipePath(id), "utf8")) as { createdAt?: string };
      if (!createdAt) continue;
      const a = readAnalysis(id);
      out.push({ id, createdAt, analysisError: a?.status === "error" ? (a.error ?? "erro") : null });
    } catch {
      // pasta sem receita (ou receita quebrada) não é projeto
    }
  }
  return out;
}

demandsRouter.get(
  "/api/dashboard/day",
  wrap(async (req, res) => {
    if (req.user?.role !== "superadmin") {
      res.status(403).json({ error: "só o superadmin vê o painel" });
      return;
    }
    const now = new Date();
    const asked = String(req.query.date ?? "");
    const day = /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : dayOf(now);
    const store = getStore();
    // eventos da janela das médias (+1 dia de folga para o fuso)
    const since = `${shiftDay(day, -AVERAGE_WINDOW_DAYS - 1)}T00:00:00Z`;
    // autoria: quem começou (todos os "start") e quem editou (tempo dos últimos 90 dias)
    const editedSince = `${shiftDay(day, -90)}T00:00:00Z`;
    const [demands, videos, events, statuses, starts, activity, users] = await Promise.all([
      store.listDemands(),
      store.listVideos(),
      store.listEventsSince(since),
      warStatuses(),
      store.listWorkEvents("1970-01-01T00:00:00Z", "start"),
      store.listEditActivity(editedSince),
      store.listUsers(),
    ]);
    res.json(
      buildDayReport({
        day,
        now,
        statuses,
        demands,
        videos,
        events,
        projects: projectInfos(),
        starts,
        activity,
        users: users.map((u) => ({ id: u.id, name: u.name })),
      })
    );
  })
);

/**
 * Desempenho por período (só superadmin): tempo real de edição, vídeos
 * editados/renderizados/entregues, médias, dias mais e menos produtivos e o
 * tempo de cada demanda (pedido → data definida → entrega).
 */
demandsRouter.get(
  "/api/dashboard/performance",
  wrap(async (req, res) => {
    if (req.user?.role !== "superadmin") {
      res.status(403).json({ error: "só o superadmin vê o painel" });
      return;
    }
    const now = new Date();
    const today = dayOf(now);
    const isDay = (v: unknown): v is string => typeof v === "string" && /^d{4}-d{2}-d{2}$/.test(v);
    let to = isDay(req.query.to) && req.query.to <= today ? req.query.to : today;
    let from = isDay(req.query.from) ? req.query.from : shiftDay(to, -29);
    if (from > to) [from, to] = [to, from];
    if (shiftDay(from, MAX_PERIOD_DAYS - 1) < to) from = shiftDay(to, -(MAX_PERIOD_DAYS - 1));
    const userId = typeof req.query.user === "string" && req.query.user ? req.query.user : null;

    const store = getStore();
    const since = `${performanceDataSince(from, to)}T00:00:00Z`;
    const demands = await store.listDemands();
    await backfillDueDates(demands).catch((e) => console.warn("Painel: datas antigas:", e));
    const [videos, activity, work, users, statuses] = await Promise.all([
      store.listVideos(),
      store.listEditActivity(since),
      store.listWorkEvents(since),
      store.listUsers(),
      warStatuses(),
    ]);
    // a data de entrega pode ter sido definida bem antes do período
    const dueDates = await store.listWorkEvents("1970-01-01T00:00:00Z", "due-date");
    res.json(
      buildPerformanceReport({
        from,
        to,
        now,
        userId,
        statuses,
        demands,
        videos,
        activity,
        work: [...work.filter((w) => w.kind !== "due-date"), ...dueDates],
        users: users.map((u) => ({ id: u.id, name: u.name })),
        trackingReady: store.trackingReady(),
      })
    );
  })
);

demandsRouter.get(
  "/api/demands/:id",
  wrap(async (req, res) => {
    const store = getStore();
    const demand = await store.getDemand(String(req.params.id));
    if (!demand) {
      res.status(404).json({ error: "demanda não encontrada" });
      return;
    }
    const [client, videos, events] = await Promise.all([
      store.getClient(demand.clientId),
      store.listVideos(demand.id),
      store.listEvents(demand.id),
    ]);
    res.json({
      demand: withProgress(demand, videos),
      client: client && { ...client, raw: undefined },
      events: events.map((e) => ({ ...e, payload: undefined })).reverse(),
    });
  })
);

/**
 * Apagar demanda (só admin e superadmin): some do Vision com os vídeos, o
 * histórico, as notificações e os projetos de edição dela (brutos, timeline e
 * renders). O War não é avisado (entrada nunca dispara saída) e o webhook passa
 * a ignorar o id, para ela não voltar no próximo status ou nota. Recusa
 * enquanto um vídeo dela está sendo baixado, analisado ou renderizado.
 */
demandsRouter.delete(
  "/api/demands/:id",
  wrap(async (req, res) => {
    if (req.user?.role !== "superadmin" && req.user?.role !== "admin") {
      res.status(403).json({ error: "só admin pode apagar demanda" });
      return;
    }
    const store = getStore();
    const demand = await store.getDemand(String(req.params.id));
    if (!demand) {
      res.status(404).json({ error: "demanda não encontrada" });
      return;
    }
    const videos = await store.listVideos(demand.id);
    const busy = videos.find(
      (v) =>
        v.auto?.status === "downloading" ||
        (v.projectId && (isAnalyzing(v.projectId) || isRendering(v.projectId)))
    );
    if (busy) {
      const what =
        busy.auto?.status === "downloading"
          ? "o download dos brutos"
          : isAnalyzing(busy.projectId!)
            ? "a análise da IA"
            : "o render";
      res.status(409).json({ error: `espere ${what} do vídeo ${pad2(busy.index)} terminar para apagar` });
      return;
    }
    await markDemandDeleted(demand.id);
    await store.deleteDemand(demand.id);
    const projects = videos.map((v) => v.projectId).filter((p): p is string => Boolean(p));
    for (const p of projects) {
      try {
        fs.rmSync(projectDir(p), { recursive: true, force: true, maxRetries: 3 });
      } catch (err) {
        // arquivo preso (Windows) não derruba a exclusão; a limpeza (retention) pega depois
        console.warn(`Apagar demanda: não deu para apagar ${p}:`, err instanceof Error ? err.message : err);
      }
    }
    console.log(`Demanda ${demand.id} ("${demand.title}") apagada por ${req.user?.name}: ${projects.length} projeto(s)`);
    res.json({ ok: true, projects: projects.length });
  })
);

demandsRouter.post(
  "/api/demands/:id/status",
  wrap(async (req, res) => {
    const status = String(req.body?.status ?? "");
    if (!status) {
      res.status(400).json({ error: "status é obrigatório" });
      return;
    }
    const demand = await changeStatus(String(req.params.id), status, req.user?.name);
    res.json({ ...demand, raw: undefined });
  })
);

/** Reenvia ao War o status atual (depois de uma falha de sincronização) */
demandsRouter.post(
  "/api/demands/:id/resync",
  wrap(async (req, res) => {
    const demand = await getStore().getDemand(String(req.params.id));
    if (!demand) {
      res.status(404).json({ error: "demanda não encontrada" });
      return;
    }
    res.json({ ...(await changeStatus(demand.id, demand.status, req.user?.name)), raw: undefined });
  })
);

// ─── Notas (conversa gestor ↔ editor, espelhada no War) ──────────────

demandsRouter.post(
  "/api/demands/:id/notes",
  wrap(async (req, res) => {
    res.json(
      await addNote(String(req.params.id), String(req.body?.texto ?? ""), req.user?.name ?? "")
    );
  })
);

demandsRouter.post(
  "/api/demands/:id/notes/resend",
  wrap(async (req, res) => {
    res.json(await resendNote(String(req.params.id), String(req.body?.criadoEm ?? "")));
  })
);

// ─── Mesmo visual nos outros vídeos da demanda ───────────────────────

/** Outros vídeos da mesma demanda que já têm projeto (para "aplicar nos outros vídeos") */
async function siblingsOf(projectId: string) {
  const store = getStore();
  const video = await store.findVideoByProject(projectId);
  if (!video) return null;
  const demand = await store.getDemand(video.demandId);
  if (!demand) return null;
  const items = videoItemsOf(demand);
  const videos = (await store.listVideos(demand.id))
    .filter((v) => v.projectId && v.projectId !== projectId)
    .sort((a, b) => a.index - b.index)
    .map((v) => ({
      projectId: v.projectId!,
      index: v.index,
      title: items[v.index - 1]?.title ?? null,
      codigo: v.codigo ?? null,
      busy: isAnalyzing(v.projectId!),
    }));
  return { demandId: demand.id, demandTitle: demand.title, videos };
}

demandsRouter.get(
  "/api/projects/:id/siblings",
  wrap(async (req, res) => {
    res.json((await siblingsOf(String(req.params.id))) ?? { demandId: null, demandTitle: null, videos: [] });
  })
);

demandsRouter.post(
  "/api/projects/:id/apply-look",
  wrap(async (req, res) => {
    const id = String(req.params.id);
    const parts = (Array.isArray(req.body?.parts) ? req.body.parts : []).filter((p: unknown): p is LookPart =>
      (LOOK_PARTS as readonly unknown[]).includes(p)
    );
    const targets: string[] = Array.isArray(req.body?.targets) ? req.body.targets.map(String) : [];
    if (parts.length === 0 || targets.length === 0) {
      res.status(400).json({ error: "Escolha o que aplicar e em quais vídeos" });
      return;
    }
    // o visual sai da receita GRAVADA deste vídeo (o editor salva antes de pedir)
    const look = takeProjectLook(loadRecipe(id));
    const allowed = new Set((await siblingsOf(id))?.videos.map((v) => v.projectId) ?? []);
    const results: { projectId: string; ok: boolean; error?: string }[] = [];
    for (const target of targets) {
      if (!allowed.has(target)) {
        results.push({ projectId: target, ok: false, error: "não é vídeo desta demanda" });
        continue;
      }
      if (isAnalyzing(target)) {
        results.push({ projectId: target, ok: false, error: "a análise da IA ainda está rodando nele" });
        continue;
      }
      try {
        const next = withImportedFiles(target, applyProjectLook(loadRecipe(target), look, parts));
        saveRecipe(next);
        if (req.user) void noteProjectWrite(target, req.user.name);
        results.push({ projectId: target, ok: true });
      } catch (err) {
        results.push({ projectId: target, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    res.json({ results });
  })
);

/** Colar itens de outro projeto: copia os arquivos dele para este e devolve os caminhos novos */
demandsRouter.post(
  "/api/projects/:id/import-assets",
  wrap(async (req, res) => {
    const id = String(req.params.id);
    loadRecipe(id);
    const files: string[] = Array.isArray(req.body?.files) ? req.body.files.map(String).slice(0, 200) : [];
    res.json({ map: importForeignFiles(id, files) });
  })
);

// ─── Notificações ────────────────────────────────────────────────────

demandsRouter.get(
  "/api/notifications",
  wrap(async (_req, res) => {
    const items = await getStore().listNotifications(40);
    res.json({ unread: items.filter((n) => !n.readAt).length, items });
  })
);

demandsRouter.post(
  "/api/notifications/read",
  wrap(async (req, res) => {
    const demandId = req.body?.demandId ? String(req.body.demandId) : undefined;
    await getStore().markNotificationsRead(demandId);
    res.json({ ok: true });
  })
);

/**
 * Cria o projeto de edição do vídeo N da demanda com os brutos enviados, na
 * ordem do formulário. `briefing` = o do War editado no Vision: vale só para
 * este projeto (vai para recipe.briefing) e nunca volta ao War. Sem o campo,
 * usa o do War.
 *
 * `restart=1` = "Recomeçar edição": o vídeo que já tem projeto ganha um novo
 * com os brutos enviados e o antigo (timeline, brutos, renders) é apagado só
 * depois que o novo existe. A entrega volta a pendente; o arquivo no Drive
 * fica e é substituído na próxima entrega (mesmo nome).
 */
demandsRouter.post(
  "/api/demands/:id/videos/:index/project",
  clipUpload.array("videos", 20),
  wrap(async (req, res) => {
    const store = getStore();
    const files = (req.files as Express.Multer.File[]) ?? [];
    const discard = () => {
      for (const f of files) fs.rmSync(f.path, { force: true });
    };
    const demand = await store.getDemand(String(req.params.id));
    const index = Number(req.params.index);
    const video = (await store.listVideos(demand?.id)).find((v) => v.index === index);
    if (!demand || !video) {
      discard();
      res.status(404).json({ error: "vídeo da demanda não encontrado" });
      return;
    }
    // o Vision está baixando os brutos deste vídeo: o projeto dele chega já já
    if (!video.projectId && video.auto?.status === "downloading") {
      discard();
      res.status(409).json({ error: "o Vision está baixando os brutos deste vídeo; espere ele terminar" });
      return;
    }
    const old = video.projectId && fs.existsSync(projectDir(video.projectId)) ? video.projectId : null;
    if (old && req.body?.restart !== "1") {
      discard();
      res.status(409).json({ error: "esse vídeo já tem um projeto", projectId: old });
      return;
    }
    // apagar no meio quebraria a fila da análise/render
    if (old && (isAnalyzing(old) || isRendering(old))) {
      discard();
      res.status(409).json({
        error: `espere ${isAnalyzing(old) ? "a análise da IA" : "o render"} terminar para recomeçar`,
        projectId: old,
      });
      return;
    }
    // mesmos limites dos clipes inseridos no editor (UPLOAD_LIMITS)
    for (const f of files) {
      const checked = await checkClipUpload(f, ["video"]);
      if ("error" in checked) {
        discard();
        res.status(400).json({ error: `${uploadName(f.originalname)}: ${checked.error}` });
        return;
      }
    }
    const briefing =
      typeof req.body?.briefing === "string"
        ? req.body.briefing.trim()
        : demand.briefing || demand.briefingText || "";
    const base = slugify(demand.title || demand.clientName).slice(0, 36);
    const recipe = await createProjectFromUploads(files, `${base}-${pad2(index)}`, briefing);
    void recordWork({
      kind: "start",
      userId: req.user?.id ?? null,
      userName: req.user?.name ?? null,
      projectId: recipe.projectId,
      demandId: demand.id,
    });
    await store.upsertVideo({
      ...video,
      projectId: recipe.projectId,
      deliveredAt: old ? null : video.deliveredAt,
      // projeto montado à mão: a edição deixa de ser do Vision
      auto: video.auto === undefined ? undefined : null,
      manualEdit: video.manualEdit === undefined ? undefined : null,
      updatedAt: new Date().toISOString(),
    });
    if (old) {
      try {
        fs.rmSync(projectDir(old), { recursive: true, force: true, maxRetries: 3 });
      } catch (err) {
        // arquivo preso (Windows) não derruba o recomeço; o projeto já saiu da demanda
        console.warn(`Recomeçar: não deu para apagar ${old}:`, err instanceof Error ? err.message : err);
      }
    }
    // transcrição, cortes e motions com o briefing já começam no servidor (tudo entra como sugestão)
    void startAutoAnalysis(recipe.projectId);
    res.json(recipe);
  })
);

/**
 * "Preparar agora" / "Tentar de novo": o Vision baixa os brutos do Drive do
 * vídeo (link do War), monta a timeline e roda a análise, sem esperar os 10 min.
 */
demandsRouter.post(
  "/api/demands/:id/videos/:index/auto",
  wrap(async (req, res) => {
    res.json(await startAutoEditNow(String(req.params.id), Number(req.params.index)));
  })
);

// ─── Clientes ────────────────────────────────────────────────────────

demandsRouter.get(
  "/api/clients",
  wrap(async (_req, res) => {
    const store = getStore();
    const [clients, demands, statuses] = await Promise.all([
      store.listClients(),
      store.listDemands(),
      warStatuses(),
    ]);
    res.json(
      clients
        .map((c) => ({
          ...c,
          raw: undefined,
          stats: clientStats(
            demands.filter((d) => d.clientId === c.id),
            statuses
          ),
        }))
        .sort((a, b) => a.name.localeCompare(b.name, "pt-BR"))
    );
  })
);

demandsRouter.get(
  "/api/clients/:id",
  wrap(async (req, res) => {
    const store = getStore();
    const client = await store.getClient(String(req.params.id));
    if (!client) {
      res.status(404).json({ error: "cliente não encontrado" });
      return;
    }
    const [demands, videos, statuses] = await Promise.all([
      store.listDemands({ clientId: client.id }),
      store.listVideos(),
      warStatuses(),
    ]);
    res.json({
      client,
      stats: clientStats(demands, statuses),
      demands: demands
        .sort((a, b) => refDate(b).localeCompare(refDate(a)))
        .map((d) => withProgress(d, videos)),
    });
  })
);

// ─── Projeto ↔ demanda ───────────────────────────────────────────────

demandsRouter.get(
  "/api/projects/:id/demand",
  wrap(async (req, res) => {
    const store = getStore();
    const video = await store.findVideoByProject(String(req.params.id));
    const demand = video && (await store.getDemand(video.demandId));
    if (!video || !demand) {
      res.json(null);
      return;
    }
    const videos = await store.listVideos(demand.id);
    res.json({ demand: withProgress(demand, videos), video, deliveryName: await deliveryName(demand, video) });
  })
);

/** Envia o render mais recente do projeto para o Drive de editados da demanda */
demandsRouter.post(
  "/api/projects/:id/deliver",
  wrap(async (req, res) => {
    const store = getStore();
    const projectId = String(req.params.id);
    const found = await store.findVideoByProject(projectId);
    const demand = found && (await store.getDemand(found.demandId));
    if (!found || !demand) {
      res.status(404).json({ error: "projeto não pertence a uma demanda" });
      return;
    }
    if (!demand.driveEditados) {
      res.status(400).json({ error: "a demanda não tem Drive para editados" });
      return;
    }
    const rendersDir = path.join(projectDir(projectId), "renders");
    const latest = fs.existsSync(rendersDir)
      ? fs
          .readdirSync(rendersDir)
          .filter((f) => f.endsWith(".mp4"))
          .map((f) => path.join(rendersDir, f))
          .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
      : undefined;
    if (!latest) {
      res.status(400).json({ error: "renderize o vídeo antes de enviar" });
      return;
    }
    // vídeo de antes do código da peça: ganha na primeira entrega. O já entregue
    // fica sem, para a nova entrega substituir o mesmo arquivo no Drive.
    const video: DemandVideo =
      found.codigo || found.deliveredAt ? found : { ...found, codigo: (await store.nextPieceCode()) ?? undefined };
    const file = await uploadToFolder(demand.driveEditados, await deliveryName(demand, video), latest);
    const updated: DemandVideo = {
      ...video,
      driveFileId: file.id,
      driveFileUrl: file.url,
      deliveredAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await store.upsertVideo(updated);
    void store
      .getClient(demand.clientId)
      .then((client) =>
        sendToBrain([
          pieceEvent({ demand, video: updated, client, status: "entregue", at: updated.deliveredAt!, format: videoFormat(projectId) }),
        ])
      )
      .catch(() => undefined);
    await recordWork({
      kind: "deliver",
      userId: req.user?.id ?? null,
      userName: req.user?.name ?? null,
      projectId,
      demandId: demand.id,
    });
    const videos = await store.listVideos(demand.id);
    const delivered = videos.filter((v) => v.deliveredAt).length;

    // último vídeo entregue: a demanda segue sozinha para o status de revisão
    let autoStatus: { status: string; syncError: string | null } | null = null;
    const target = process.env.VISION_STATUS_ON_DELIVERY ?? "Aprovação do Gestor";
    if (target && delivered === videos.length && demand.status.toLowerCase() !== target.toLowerCase()) {
      try {
        const moved = await changeStatus(demand.id, target, req.user?.name);
        autoStatus = { status: moved.status, syncError: moved.syncError };
      } catch (e) {
        // status não permitido pelo War: a entrega vale, só não move a demanda
        autoStatus = { status: demand.status, syncError: e instanceof Error ? e.message : String(e) };
      }
    }
    res.json({ video: updated, delivered, total: videos.length, autoStatus });
  })
);

// ─── Integrações ─────────────────────────────────────────────────────

demandsRouter.get(
  "/api/integrations",
  wrap(async (_req, res) => {
    res.json({
      storage: getStore().kind,
      webhookConfigured: Boolean(webhookSecret()),
      drive: await driveStatus(),
    });
  })
);

demandsRouter.get("/api/google/connect", (_req, res, next) => {
  try {
    res.redirect(authUrl());
  } catch (err) {
    next(err);
  }
});

demandsRouter.get(
  "/api/google/callback",
  wrap(async (req, res) => {
    try {
      await handleCallback(String(req.query.code ?? ""), String(req.query.state ?? ""));
      res.redirect("/#/demandas?drive=ok");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.redirect(`/#/demandas?drive=erro&msg=${encodeURIComponent(msg)}`);
    }
  })
);

demandsRouter.post(
  "/api/google/disconnect",
  wrap(async (_req, res) => {
    await disconnect();
    res.json({ ok: true });
  })
);
