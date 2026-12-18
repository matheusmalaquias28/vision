import type { CaptionBlock, CaptionStyle, Segment, Timeline, Word } from "./schema";
import { isSourceWordKept, outputToSource, segmentDuration, sourceToOutput } from "./time";

/** Teto de palavras de um bloco no modo "por frase" (transcrição antiga sem pontuação não vira um bloco só) */
export const SENTENCE_BLOCK_MAX_WORDS = 30;

/** Limite de palavras por bloco que o estilo pede (por frase = só a frase/pausa fecha o bloco) */
export function captionBlockLimit(style: Pick<CaptionStyle, "blockBy" | "maxWordsPerBlock">): number {
  return style.blockBy === "sentence" ? SENTENCE_BLOCK_MAX_WORDS : style.maxWordsPerBlock;
}

/** Pausa entre palavras que força um novo bloco de legenda (s) */
export const DEFAULT_BLOCK_GAP_SECONDS = 0.8;

// ─── Pontuação: o fim de frase fecha o bloco ─────────────────────────

/** Pontuação que fecha frase (pode vir seguida de aspas/parênteses) */
const SENTENCE_END_RE = /[.?!…]["'”»)\]]*$/;
/** Abreviação com ponto que NÃO fecha frase ("Dr. Fábio", "art. 5") */
const ABBREVIATIONS = new Set(["dr", "dra", "sr", "sra", "srta", "prof", "profa", "art", "arts", "pag", "av", "inc", "obs", "exa", "vs"]);

/** Chave para casar palavra e texto: minúsculas, sem acento nem pontuação */
const wordKey = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "");

/**
 * Marca `sentenceEnd` nas palavras onde a frase termina. O Whisper devolve as
 * palavras com tempo SEM pontuação e, à parte, o texto corrido COM pontuação:
 * aqui os dois são casados na ordem (tolerando palavra que o texto junta ou
 * separa e trechos que não batem, que se ressincronizam adiante).
 */
export function markSentenceEnds(words: Word[], text: string): Word[] {
  const tokens: { key: string; end: boolean }[] = [];
  for (const raw of (text ?? "").split(/\s+/)) {
    if (!raw) continue;
    const key = wordKey(raw);
    const punct = SENTENCE_END_RE.test(raw);
    const end = punct && !(/\.["'”»)\]]*$/.test(raw) && ABBREVIATIONS.has(key));
    // "..." ou "—" soltos: a pontuação vale para a palavra de antes
    if (!key) {
      if (end && tokens.length > 0) tokens[tokens.length - 1].end = true;
      continue;
    }
    tokens.push({ key, end });
  }
  const out = words.slice();
  const mark = (i: number) => {
    out[i] = { ...out[i], sentenceEnd: true };
  };
  let i = 0;
  let j = 0;
  /** Parte do token ainda não casada (texto juntou várias palavras num token) */
  let rest: string | null = null;
  const LOOK = 5;
  while (i < words.length && j < tokens.length) {
    const wk = wordKey(words[i].text);
    if (!wk) {
      i++;
      continue;
    }
    const tk: string = rest ?? tokens[j].key;
    if (wk === tk) {
      if (tokens[j].end) mark(i);
      i++;
      j++;
      rest = null;
      continue;
    }
    if (tk.startsWith(wk)) {
      rest = tk.slice(wk.length);
      i++;
      continue;
    }
    if (rest === null && wk.startsWith(tk)) {
      // uma palavra = vários tokens ("pra-que" no texto como "pra que")
      let acc = tk;
      let k = j;
      while (acc.length < wk.length && k + 1 < tokens.length && wk.startsWith(acc + tokens[k + 1].key)) {
        k++;
        acc += tokens[k].key;
      }
      if (acc === wk) {
        if (tokens[k].end) mark(i);
        i++;
        j = k + 1;
        continue;
      }
    }
    // desencontro: ressincroniza no próximo ponto em que os dois batem
    rest = null;
    const t = tokens.slice(j + 1, j + 1 + LOOK).findIndex((x) => x.key === wk);
    if (t >= 0) {
      j += t + 1;
      continue;
    }
    const w = words.slice(i + 1, i + 1 + LOOK).findIndex((x) => wordKey(x.text) === tokens[j].key);
    if (w >= 0) {
      i += w + 1;
      continue;
    }
    i++;
    j++;
  }
  return out;
}

/**
 * Agrupa palavras (ordenadas por start) em blocos de legenda.
 * Quebra quando o bloco enche, quando há uma pausa longa na fala ou quando a
 * frase termina (`sentenceEnd`): fim de uma frase e começo da outra nunca
 * dividem a mesma legenda.
 */
export function groupWordsIntoBlocks(
  words: Word[],
  maxWordsPerBlock: number,
  gapSeconds: number = DEFAULT_BLOCK_GAP_SECONDS,
  sourceId: string | null = null
): CaptionBlock[] {
  const blocks: CaptionBlock[] = [];
  let current: Word[] = [];
  const flush = () => {
    if (current.length === 0) return;
    blocks.push({
      id: `cap_${String(blocks.length + 1).padStart(2, "0")}`,
      sourceId,
      words: current,
    });
    current = [];
  };
  for (const word of words) {
    const prev = current[current.length - 1];
    if (
      current.length >= maxWordsPerBlock ||
      (prev && word.start - prev.end > gapSeconds)
    ) {
      flush();
    }
    current.push(word);
    if (word.sentenceEnd) flush();
  }
  flush();
  return blocks;
}

/** Duração mínima para considerar que a palavra tem timing próprio (s) */
const MIN_WORD_SECONDS = 0.04;
/** Quanto tempo uma palavra sem timing pode "pegar" da pausa anterior (s) */
const BORROW_PER_WORD_SECONDS = 0.15;

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/**
 * O Whisper às vezes devolve palavras com duração zero empilhadas no fim da
 * anterior ("um" 5.42–5.82, "pouquinho" 5.82–5.82). Sem duração a palavra não
 * acende na legenda nem pode ser cortada sozinha. Redistribui o trecho do
 * grupo colado entre as palavras, proporcional ao tamanho de cada uma; se o
 * grupo inteiro não tem duração, avança sobre a pausa anterior.
 */
export function spreadCollapsedWords(words: Word[]): Word[] {
  const out = words.map((w) => ({ ...w }));
  let i = 0;
  while (i < out.length) {
    let j = i;
    while (
      j + 1 < out.length &&
      out[j + 1].end - out[j + 1].start < MIN_WORD_SECONDS &&
      Math.abs(out[j + 1].start - out[j].end) < 0.01
    ) {
      j++;
    }
    const collapsedAlone = j === i && out[i].end - out[i].start < MIN_WORD_SECONDS;
    if (j > i || collapsedAlone) {
      const group = out.slice(i, j + 1);
      const end = group[group.length - 1].end;
      let start = group[0].start;
      const needed = group.length * BORROW_PER_WORD_SECONDS;
      if (end - start < group.length * MIN_WORD_SECONDS) {
        const floor = i > 0 ? out[i - 1].end : 0;
        start = Math.max(floor, Math.min(start, end - needed));
      }
      const totalChars = group.reduce((a, w) => a + Math.max(w.text.length, 1), 0);
      let cursor = start;
      group.forEach((w, k) => {
        const slice = (Math.max(w.text.length, 1) / totalChars) * (end - start);
        out[i + k].start = round3(cursor);
        cursor += slice;
        out[i + k].end = k === group.length - 1 ? end : round3(cursor);
      });
    }
    i = j + 1;
  }
  return out;
}

/**
 * Agrupa as palavras de UM clipe olhando o vídeo já cortado: o limite de
 * palavras conta só as que ficam (vício/retomada cortados não roubam lugar,
 * nem sobra bloco de uma palavra visível) e a quebra vem de onde a pessoa
 * parou de verdade — uma pausa cortada ou a pausa que sobrou no corte maior
 * que `gapSeconds`. Palavras cortadas seguem no bloco (o editor por texto
 * precisa delas para restaurar) e somem no render.
 */
function groupWordsAfterCuts(
  words: Word[],
  maxWordsPerBlock: number,
  gapSeconds: number,
  sourceId: string,
  timeline: Pick<Timeline, "segments" | "suggestedCuts">
): CaptionBlock[] {
  const { segments } = timeline;
  const pauseCuts = timeline.suggestedCuts.filter(
    (c) => c.sourceId === sourceId && c.status === "accepted" && (c.reason === "pause" || c.reason === "silence")
  );
  // 1. frases: quebra onde a pessoa parou (pausa cortada ou pausa que sobrou)
  const phrases: { word: Word; kept: boolean }[][] = [];
  let phrase: { word: Word; kept: boolean }[] = [];
  let prevKept: Word | null = null;
  for (const word of words) {
    const kept = isSourceWordKept(segments, sourceId, word.start, word.end);
    if (kept && prevKept) {
      const pauseCut = pauseCuts.some((c) => c.sourceStart >= prevKept!.end - 0.05 && c.sourceEnd <= word.start + 0.05);
      const outPrev = sourceToOutput(segments, sourceId, prevKept.end) ?? sourceToOutput(segments, sourceId, (prevKept.start + prevKept.end) / 2);
      const outNext = sourceToOutput(segments, sourceId, word.start) ?? sourceToOutput(segments, sourceId, (word.start + word.end) / 2);
      const gap = outPrev !== null && outNext !== null ? outNext - outPrev : 0;
      if ((pauseCut || gap > gapSeconds) && phrase.length > 0) {
        phrases.push(phrase);
        phrase = [];
      }
    }
    phrase.push({ word, kept });
    if (kept) prevKept = word;
    // fim de frase (pontuação) fecha a frase, mesmo sem pausa
    if (word.sentenceEnd) {
      phrases.push(phrase);
      phrase = [];
    }
  }
  if (phrase.length > 0) phrases.push(phrase);

  // 2. cada frase em blocos equilibrados (5 palavras com limite 4 = 3 + 2, não 4 + 1)
  const blocks: CaptionBlock[] = [];
  for (const p of phrases) {
    const n = p.filter((x) => x.kept).length;
    const parts = Math.max(1, Math.ceil(n / maxWordsPerBlock));
    const sizes = Array.from({ length: parts }, (_, i) => Math.floor(n / parts) + (i < n % parts ? 1 : 0));
    let current: Word[] = [];
    let keptInBlock = 0;
    let part = 0;
    for (const { word, kept } of p) {
      if (kept && keptInBlock >= sizes[part] && part < parts - 1) {
        blocks.push({ id: "", sourceId, words: current });
        current = [];
        keptInBlock = 0;
        part++;
      }
      current.push(word);
      if (kept) keptInBlock++;
    }
    if (current.length > 0) blocks.push({ id: "", sourceId, words: current });
  }
  return blocks.map((b, i) => ({ ...b, id: `cap_${String(i + 1).padStart(2, "0")}` }));
}

/**
 * Reagrupa os blocos existentes (preserva texto e timing das palavras,
 * só muda a divisão em blocos). Usado quando o usuário muda
 * maxWordsPerBlock no estilo e depois que os cortes são aplicados (com
 * `timeline`: agrupa pelo vídeo cortado, ver groupWordsAfterCuts).
 */
export function regroupBlocks(
  blocks: CaptionBlock[],
  maxWordsPerBlock: number,
  gapSeconds: number = DEFAULT_BLOCK_GAP_SECONDS,
  timeline?: Pick<Timeline, "segments" | "suggestedCuts">
): CaptionBlock[] {
  // reagrupa por fonte separadamente (timestamps de fontes diferentes
  // não são comparáveis) e re-numera os ids no final
  const bySource = new Map<string | null, CaptionBlock[]>();
  for (const b of blocks) {
    const list = bySource.get(b.sourceId) ?? [];
    list.push(b);
    bySource.set(b.sourceId, list);
  }
  const all: CaptionBlock[] = [];
  for (const [sourceId, group] of bySource) {
    const words = group
      .flatMap((b) => b.words)
      .slice()
      .sort((a, b) => a.start - b.start);
    all.push(
      ...(timeline && sourceId !== null
        ? groupWordsAfterCuts(words, maxWordsPerBlock, gapSeconds, sourceId, timeline)
        : groupWordsIntoBlocks(words, maxWordsPerBlock, gapSeconds, sourceId))
    );
  }
  return all.map((b, i) => ({
    ...b,
    id: `cap_${String(i + 1).padStart(2, "0")}`,
  }));
}

// ─── Tamanho fixo: frase longa vira partes que cabem ─────────────────

export interface PaginateOptions {
  /** Largura máxima de uma linha (px) */
  maxWidth: number;
  /** Linhas por parte */
  maxLines: number;
  /** Máximo de palavras por linha (0 = livre) */
  wordsPerLine: number;
  /** Largura da palavra sozinha (px), já em caixa alta se for o caso */
  measure: (text: string) => number;
  /** Espaço que cada palavra ocupa além da própria largura (margens, contorno) */
  perWord: number;
}

const ENDS_CLAUSE = /[.,!?;:…]$/;

/**
 * Divide as palavras de um bloco em partes (páginas) que cabem em
 * `maxLines` linhas de `maxWidth` no tamanho FIXO da fonte, e cada parte em
 * linhas equilibradas. Usa o menor número de partes possível e distribui as
 * palavras por igual entre elas, preferindo quebrar depois de vírgula/ponto
 * e evitando parte ou linha com uma palavra sozinha. Uma palavra mais larga
 * que a linha ocupa a linha sozinha (o render reduz só essa linha).
 * Retorna partes → linhas → palavras.
 */
export function paginateWords<W extends { text: string }>(words: W[], o: PaginateOptions): W[][][] {
  if (words.length === 0) return [];
  const w = words.map((x) => o.measure(x.text) + o.perWord);
  const maxLines = Math.max(1, o.maxLines);
  const perLine = o.wordsPerLine > 0 ? o.wordsPerLine : Infinity;
  const width = (a: number, b: number) => {
    let sum = 0;
    for (let i = a; i < b; i++) sum += w[i];
    return sum;
  };

  /** Linhas mínimas e equilibradas para words[a..b) (null se precisar de mais que maxLines) */
  const lineBreak = (a: number, b: number): number[] | null => {
    // menor número de linhas pelo guloso
    let lines = 0;
    let i = a;
    while (i < b) {
      let j = i + 1;
      while (j < b && j - i < perLine && width(i, j + 1) <= o.maxWidth) j++;
      lines++;
      i = j;
    }
    if (lines > maxLines) return null;
    if (lines === 1) return [b];
    // com o mesmo número de linhas, a divisão que minimiza a linha mais larga
    // linha com uma palavra só (numa parte de 3+ palavras) pesa como uma linha cheia a mais
    const orphan = (start: number, end: number) => (end - start === 1 && b - a > 2 ? o.maxWidth : 0);
    let best: { ends: number[]; cost: number } | null = null;
    const search = (start: number, left: number, ends: number[], worst: number, penalty: number) => {
      if (left === 1) {
        if (b - start > perLine) return;
        const lw = width(start, b);
        if (lw > o.maxWidth && b - start > 1) return;
        const cost = Math.max(worst, lw) + penalty + orphan(start, b);
        if (!best || cost < best.cost) best = { ends: [...ends, b], cost };
        return;
      }
      for (let end = start + 1; end <= b - (left - 1); end++) {
        if (end - start > perLine) break;
        const lw = width(start, end);
        if (lw > o.maxWidth && end - start > 1) break;
        search(end, left - 1, [...ends, end], Math.max(worst, lw), penalty + orphan(start, end));
      }
    };
    search(a, lines, [], 0, 0);
    return best ? (best as { ends: number[] }).ends : null;
  };

  // menor número de partes (guloso) …
  let pagesNeeded = 0;
  for (let i = 0; i < words.length; ) {
    let j = i + 1;
    while (j < words.length && lineBreak(i, j + 1)) j++;
    pagesNeeded++;
    i = j;
  }

  // … e a divisão mais equilibrada com esse número (DP pequena: blocos têm poucas palavras)
  const n = words.length;
  const total = width(0, n);
  const target = total / pagesNeeded;
  const INF = Number.POSITIVE_INFINITY;
  const cost: number[][] = Array.from({ length: pagesNeeded + 1 }, () => Array(n + 1).fill(INF));
  const from: number[][] = Array.from({ length: pagesNeeded + 1 }, () => Array(n + 1).fill(-1));
  cost[0][0] = 0;
  for (let k = 1; k <= pagesNeeded; k++) {
    for (let b = 1; b <= n; b++) {
      for (let a = k - 1; a < b; a++) {
        if (cost[k - 1][a] === INF || !lineBreak(a, b)) continue;
        const pw = width(a, b);
        let c = (pw - target) ** 2;
        if (pagesNeeded > 1 && b - a === 1) c += target ** 2; // parte com uma palavra só
        if (b < n && ENDS_CLAUSE.test(words[b - 1].text)) c -= (target * 0.35) ** 2; // quebra natural
        const v = cost[k - 1][a] + c;
        if (v < cost[k][b]) {
          cost[k][b] = v;
          from[k][b] = a;
        }
      }
    }
  }
  const bounds: number[] = [];
  if (cost[pagesNeeded][n] === INF) {
    // não deveria acontecer; volta para o guloso
    for (let i = 0; i < n; ) {
      let j = i + 1;
      while (j < n && lineBreak(i, j + 1)) j++;
      bounds.push(j);
      i = j;
    }
  } else {
    for (let k = pagesNeeded, b = n; k > 0; k--) {
      bounds.unshift(b);
      b = from[k][b];
    }
  }

  const pages: W[][][] = [];
  let start = 0;
  for (const end of bounds) {
    const ends = lineBreak(start, end) ?? [end];
    const lines: W[][] = [];
    let ls = start;
    for (const le of ends) {
      lines.push(words.slice(ls, le));
      ls = le;
    }
    pages.push(lines);
    start = end;
  }
  return pages;
}

/**
 * Palavras do bloco que estão no vídeo final (o meio da palavra foi mantido).
 * Mesma regra do render: palavra cortada some, o resto do bloco fica.
 */
export function keptCaptionWords(segments: Segment[], block: CaptionBlock): Word[] {
  if (block.sourceId === null) return block.words;
  const sourceId = block.sourceId;
  return block.words.filter((w) => isSourceWordKept(segments, sourceId, w.start, w.end));
}

/** Onde [from, to) de um clipe aparece primeiro no vídeo final */
function firstOutputSpan(segments: Segment[], sourceId: string, from: number, to: number): { start: number; end: number } | null {
  let acc = 0;
  for (const s of segments) {
    if (s.sourceId === sourceId) {
      const a = Math.max(from, s.sourceStart);
      const b = Math.min(to, s.sourceEnd);
      if (b > a) return { start: acc + a - s.sourceStart, end: acc + b - s.sourceStart };
    }
    acc += segmentDuration(s);
  }
  return null;
}

/** Tempo que o bloco continua visível depois da última palavra (s), no automático */
export const CAPTION_HOLD_SECONDS = 0.3;
/** Menor duração de um bloco ajustado à mão (s) */
export const MIN_CAPTION_SECONDS = 0.1;

/**
 * Quando o bloco aparece e some, no tempo das palavras dele (bruto do clipe;
 * tempo final na narração). `start`/`end` do bloco = ajuste manual; sem
 * eles, da 1ª palavra até a folga depois da última (render antigo).
 */
export function captionBlockSpan(block: CaptionBlock): { start: number; end: number } {
  const start = block.start ?? block.words[0].start;
  const end = block.end ?? block.words[block.words.length - 1].end + CAPTION_HOLD_SECONDS;
  return { start, end: Math.max(end, start + MIN_CAPTION_SECONDS) };
}

/** Bloco com a duração ajustada à mão (início e/ou fim) */
export const captionHasManualTiming = (block: CaptionBlock) => block.start != null || block.end != null;

/**
 * Instante de um clipe no vídeo final; se caiu num trecho cortado, a borda
 * do trecho mantido mais perto na direção pedida (é o que o render mostra).
 */
function sourceToOutputNear(segments: Segment[], sourceId: string, t: number, toward: "after" | "before"): number | null {
  const exact = sourceToOutput(segments, sourceId, t);
  if (exact !== null) return exact;
  let acc = 0;
  let best: { out: number; dist: number } | null = null;
  for (const s of segments) {
    if (s.sourceId === sourceId) {
      const dist = toward === "after" ? s.sourceStart - t : t - s.sourceEnd;
      const out = toward === "after" ? acc : acc + segmentDuration(s);
      if (dist >= 0 && (!best || dist < best.dist)) best = { out, dist };
    }
    acc += segmentDuration(s);
  }
  return best?.out ?? null;
}

/**
 * Trecho do vídeo final ocupado pelo bloco: da primeira à última palavra
 * mantida (ou das bordas ajustadas à mão). null = todas as palavras foram
 * cortadas. Um corte na primeira palavra (muleta "Então") não pode esconder o
 * resto do bloco da timeline.
 */
export function captionBlockOutputRange(segments: Segment[], block: CaptionBlock): { start: number; end: number } | null {
  const words = keptCaptionWords(segments, block);
  if (words.length === 0) return null;
  const first = words[0];
  const last = words[words.length - 1];
  if (block.sourceId === null) {
    const span = captionBlockSpan(block);
    return { start: block.start != null ? span.start : first.start, end: block.end != null ? span.end : last.end };
  }
  const a = firstOutputSpan(segments, block.sourceId, first.start, first.end);
  const b = firstOutputSpan(segments, block.sourceId, last.start, last.end);
  if (!a) return null;
  let start = a.start;
  let end = Math.max(b?.end ?? a.end, a.end);
  if (block.start != null) start = sourceToOutputNear(segments, block.sourceId, block.start, "after") ?? start;
  if (block.end != null) end = sourceToOutputNear(segments, block.sourceId, block.end, "before") ?? end;
  return { start, end: Math.max(end, start + 0.01) };
}

// ─── Bloco no ar em cada quadro ────────────────────────────────────

/**
 * Maior buraco sem legenda entre duas frases que a ponte cobre (s). Depois de
 * um corte, a frase anterior termina dentro da pausa cortada e a próxima
 * começa uns milissegundos depois do início do trecho: sobravam 1–2 quadros
 * sem legenda. No pop (entrada seca) isso aparecia como legenda piscando no
 * MP4; nos suaves o fade de saída escondia.
 */
export const CAPTION_BRIDGE_SECONDS = 0.15;

/** Bloco no ar: índice em `blocks`, instante de referência dele e o quadro usado */
export type CaptionPick = { index: number; sourceTime: number; frame: number };

/**
 * Bloco no ar no quadro `frame` (sem ponte). Blocos com sourceId usam o tempo
 * do clipe bruto; sourceId null (narração) usa o tempo do vídeo final. Na
 * folga depois da última palavra o próximo já pode ter começado: vale o que
 * começou por último. Bloco com todas as palavras cortadas não aparece.
 */
export function captionBlockAt(segments: Segment[], blocks: CaptionBlock[], frame: number, fps: number): CaptionPick | null {
  const outputTime = frame / fps;
  const st = outputToSource(segments, outputTime);
  const refTime = (b: CaptionBlock): number | null => {
    if (b.sourceId === null) return outputTime;
    if (st === null || st.sourceId !== b.sourceId) return null;
    return st.seconds;
  };
  const startOut = (b: CaptionBlock) => {
    const t = captionBlockSpan(b).start;
    return b.sourceId === null ? t : (sourceToOutput(segments, b.sourceId, t) ?? -Infinity);
  };
  let best = -1;
  blocks.forEach((b, i) => {
    const t = refTime(b);
    if (t === null) return;
    const { start, end } = captionBlockSpan(b);
    if (t >= start && t <= end && (best < 0 || startOut(b) > startOut(blocks[best]))) best = i;
  });
  if (best < 0 || keptCaptionWords(segments, blocks[best]).length === 0) return null;
  return { index: best, sourceTime: refTime(blocks[best])!, frame };
}

/**
 * Bloco que a legenda mostra no quadro: `captionBlockAt` + ponte. Num buraco
 * de até `CAPTION_BRIDGE_SECONDS` entre duas frases, a anterior fica parada
 * como estava no último quadro dela (nada pisca, nada da próxima frase
 * aparece antes da hora). `hidden` = instantes sem legenda (tela cheia): não
 * contam como frase no ar.
 */
export function captionAt(
  segments: Segment[],
  blocks: CaptionBlock[],
  frame: number,
  fps: number,
  hidden: (outputTime: number) => boolean = () => false
): CaptionPick | null {
  const at = (f: number) => (hidden(f / fps) ? null : captionBlockAt(segments, blocks, f, fps));
  const now = at(frame);
  if (now || hidden(frame / fps)) return now;
  const maxGap = Math.max(1, Math.round(CAPTION_BRIDGE_SECONDS * fps));
  for (let back = 1; back <= maxGap; back++) {
    const prev = at(frame - back);
    if (!prev) continue;
    // buraco = quadros sem legenda entre a frase anterior e a próxima
    for (let ahead = 1; back + ahead - 1 <= maxGap; ahead++) {
      if (at(frame + ahead)) return prev;
    }
    return null;
  }
  return null;
}
