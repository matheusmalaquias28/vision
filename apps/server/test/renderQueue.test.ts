import { describe, expect, it, vi } from "vitest";

// render de mentira: cada um termina quando o teste manda
const finishers: (() => void)[] = [];
// render cancelado só termina de fechar quando o teste manda
const stoppers: (() => void)[] = [];
vi.mock("../src/render/renderJob", () => ({
  renderRecipe: (recipe: { projectId: string }, onProgress?: (f: number) => void, signal?: AbortSignal) =>
    new Promise<{ outputPath: string }>((resolve, reject) => {
      onProgress?.(0.5);
      signal?.addEventListener("abort", () => stoppers.push(() => reject(new Error("renderMedia() got cancelled"))));
      finishers.push(() => resolve({ outputPath: `/x/media/projects/${recipe.projectId}/renders/r.mp4` }));
    }),
}));
vi.mock("../src/project", () => ({ loadRecipe: (projectId: string) => ({ projectId }) }));
// o painel de desempenho não grava nada durante o teste
vi.mock("../src/demands/tracking", () => ({ recordWork: async () => {} }));

const { activeJobFor, cancelRender, enqueueRender, getJob, isRendering } = await import("../src/render/queue");
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("fila de render", () => {
  it("clicar de novo enquanto espera não enfileira outro render do mesmo vídeo", async () => {
    const a = enqueueRender("p1");
    await tick();
    expect(getJob(a.id)).toMatchObject({ status: "rendering", progress: 0.5 });

    // p2 espera atrás de p1; o 2º clique em p2 devolve o mesmo job
    const b1 = enqueueRender("p2");
    const b2 = enqueueRender("p2");
    expect(b2.id).toBe(b1.id);
    expect(b1).toMatchObject({ status: "queued", ahead: 1 });

    // p1 já renderizando: entra um novo (edições feitas depois), mas só um
    const a2 = enqueueRender("p1");
    const a3 = enqueueRender("p1");
    expect(a2.id).not.toBe(a.id);
    expect(a3.id).toBe(a2.id);
    expect(getJob(a2.id)!.ahead).toBe(2);

    // o editor reaberto acha o render mais recente ainda ativo
    expect(activeJobFor("p1")!.id).toBe(a2.id);
    expect(activeJobFor("p3")).toBeNull();

    finishers.shift()!();
    await tick();
    await tick();
    expect(getJob(a.id)).toMatchObject({ status: "done", progress: 1 });
    expect(getJob(b1.id)).toMatchObject({ status: "rendering" });
    expect(getJob(a2.id)!.ahead).toBe(1);

    finishers.shift()!();
    await tick();
    await tick();
    finishers.shift()!();
    await tick();
    await tick();
    expect(isRendering("p1")).toBe(false);
    expect(isRendering("p2")).toBe(false);
    expect(getJob("job_que_nao_existe")).toBeUndefined();
  });

  it("cancelar na fila tira só aquele render; os outros seguem", async () => {
    finishers.length = 0;
    const a = enqueueRender("c1");
    const b = enqueueRender("c2");
    const c = enqueueRender("c3");
    await tick();
    expect(cancelRender(b.id)).toMatchObject({ status: "canceled" });
    expect(isRendering("c2")).toBe(false);
    expect(getJob(a.id)!.status).toBe("rendering");
    expect(getJob(c.id)!.ahead).toBe(1);

    finishers.shift()!();
    await tick();
    await tick();
    // c2 nunca começou: a vez passou direto para c3
    expect(getJob(b.id)!.status).toBe("canceled");
    expect(getJob(c.id)!.status).toBe("rendering");
    finishers.shift()!();
    await tick();
    await tick();
    expect(getJob(c.id)!.status).toBe("done");
  });

  it("cancelar o que está renderizando: continua ativo até parar, e o próximo só começa depois", async () => {
    finishers.length = 0;
    const a = enqueueRender("d1");
    const b = enqueueRender("d2");
    await tick();
    expect(cancelRender(a.id)).toMatchObject({ status: "rendering", canceling: true });
    cancelRender(a.id); // clicar de novo não muda nada
    expect(stoppers).toHaveLength(1);
    expect(isRendering("d1")).toBe(true);
    expect(getJob(b.id)!.status).toBe("queued");

    stoppers.shift()!();
    await tick();
    await tick();
    const done = getJob(a.id)!;
    expect(done.status).toBe("canceled");
    expect(done.error).toBeUndefined();
    expect(done.canceling).toBeUndefined();
    expect(getJob(b.id)!.status).toBe("rendering");

    finishers.pop()!();
    await tick();
    await tick();
    // cancelar depois de pronto não desfaz; job desconhecido = undefined
    expect(cancelRender(b.id)!.status).toBe("done");
    expect(cancelRender("job_que_nao_existe")).toBeUndefined();
  });
});
