import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  deleteIllustration,
  generateIllustration,
  listIllustrations,
  MAX_GENERATIONS_PER_PROJECT,
} from "../src/creative/illustrate";
import { fromRecipePath, projectDir } from "../src/paths";

/** OpenAI simulada: devolve a imagem em base64 na própria resposta */
function fakeOpenAI() {
  const calls: { url: string; method: string; body?: any; auth?: string }[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined, auth: headers.Authorization });
    return Response.json({ created: 1, data: [{ b64_json: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64") }] });
  }) as typeof fetch;
  return { impl, calls };
}

describe("ilustração na OpenAI", () => {
  const id = `__test-illus-${Date.now().toString(36)}`;
  const prevKey = process.env.OPENAI_API_KEY;
  beforeAll(() => {
    process.env.OPENAI_API_KEY = "chave-de-teste";
    fs.mkdirSync(projectDir(id), { recursive: true });
  });
  afterAll(() => {
    fs.rmSync(projectDir(id), { recursive: true, force: true });
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
  });

  it("pede 1:1 em 1K, espera a tarefa e baixa a imagem para os assets do projeto", async () => {
    const api = fakeOpenAI();
    const r = await generateIllustration(id, "celular com mensagem de ameaça", { fetchImpl: api.impl });
    expect(r.cached).toBe(false);
    expect(r.file).toMatch(new RegExp(`^media/projects/${id}/assets/illus-[0-9a-f]{12}\\.jpg$`));
    expect(fs.existsSync(fromRecipePath(r.file))).toBe(true);
    const post = api.calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("https://api.openai.com/v1/images/generations");
    expect(post.body).toMatchObject({ model: "gpt-image-2", size: "1024x1024", n: 1 });
    expect(post.body.prompt).toMatch(/celular com mensagem de ameaça/);
    expect(post.auth).toBe("Bearer chave-de-teste");
    expect(api.calls).toHaveLength(1);
  });

  it("mesma descrição reaproveita sem gastar crédito; 'outra' gera de novo", async () => {
    const api = fakeOpenAI();
    const again = await generateIllustration(id, "celular com mensagem de ameaça", { fetchImpl: api.impl });
    expect(again.cached).toBe(true);
    expect(api.calls).toHaveLength(0);
    const fresh = await generateIllustration(id, "celular com mensagem de ameaça", { fresh: true, fetchImpl: api.impl });
    expect(fresh.cached).toBe(false);
    expect(fresh.file).not.toBe(again.file);
  });

  it("recusa da moderação vira erro legível; teto de gerações por projeto", async () => {
    const blocked = (async () =>
      Response.json(
        { error: { code: "moderation_blocked", message: "Your request was rejected" } },
        { status: 400 }
      )) as typeof fetch;
    await expect(generateIllustration(id, "martelo de juiz", { fetchImpl: blocked })).rejects.toThrow(/moderação/);

    const index = JSON.parse(fs.readFileSync(`${projectDir(id)}/illustrations.json`, "utf8"));
    const full = Array.from({ length: MAX_GENERATIONS_PER_PROJECT }, (_, i) => ({ ...index[0], hash: `h${i}` }));
    fs.writeFileSync(`${projectDir(id)}/illustrations.json`, JSON.stringify(full));
    await expect(generateIllustration(id, "outra coisa", { fetchImpl: fakeOpenAI().impl })).rejects.toThrow(/limite/);
  });
});

describe("controle das imagens geradas", () => {
  const id = `__test-illus-ctl-${Date.now().toString(36)}`;
  const prevKey = process.env.OPENAI_API_KEY;
  beforeAll(() => {
    process.env.OPENAI_API_KEY = "chave-de-teste";
    fs.mkdirSync(projectDir(id), { recursive: true });
  });
  afterAll(() => {
    fs.rmSync(projectDir(id), { recursive: true, force: true });
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
  });

  it("lista as geradas (mais nova primeiro); apagar só as fora de uso; apagada continua contando no teto", async () => {
    const a = await generateIllustration(id, "martelo de juiz", { fetchImpl: fakeOpenAI().impl });
    const b = await generateIllustration(id, "contrato assinado", { fetchImpl: fakeOpenAI().impl });
    let list = listIllustrations(id);
    expect(list.items.map((i) => i.subject)).toEqual(["contrato assinado", "martelo de juiz"]);
    expect(list).toMatchObject({ generated: 2, limit: MAX_GENERATIONS_PER_PROJECT });
    expect(() => deleteIllustration(id, a.file, new Set([a.file]))).toThrow(/em uso/);
    deleteIllustration(id, a.file, new Set([b.file]));
    expect(fs.existsSync(fromRecipePath(a.file))).toBe(false);
    list = listIllustrations(id);
    expect(list.items.map((i) => i.file)).toEqual([b.file]);
    expect(list.generated).toBe(2);
    // a mesma descrição de uma apagada gera de novo (não reaproveita arquivo que sumiu)
    const again = await generateIllustration(id, "martelo de juiz", { fetchImpl: fakeOpenAI().impl });
    expect(again.cached).toBe(false);
  });
});
