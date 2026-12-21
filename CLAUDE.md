# VISION — editor de vídeo com IA (uso pessoal)

Vídeos curtos (máx 3 min, `MAX_VIDEO_SECONDS`). A IA gera uma "receita de edição" em JSON; o Remotion
renderiza. Cortes entram APLICADOS (sem aprovação; o operador desfaz no
editor). O resto da IA (motions, transições, música, imagens) entra pendente
e é planejado DEPOIS dos cortes, sobre o vídeo final.

## Arquitetura

- `packages/recipe` — fonte da verdade: schema zod da receita, tipos e
  utilitários de tempo (`sourceToOutput`, `applyCutToSegments`...). Qualquer
  mudança no formato da receita começa aqui, com testes.
- `packages/video` — composições Remotion. `src/index.ts` registra o root (só
  para bundle/render); consumidores importam de `src/exports.ts`.
- `apps/server` — pipeline ffmpeg/Whisper + CLI (`src/cli.ts`) + render.
- Binários ffmpeg/ffprobe vêm de `ffmpeg-static`/`ffprobe-static` (npm), não do
  sistema.

## Convenções críticas

- Timestamps em segundos no tempo do VÍDEO BRUTO (exceto overlays e
  `audioClips`: tempo do vídeo final). Conversão via `packages/recipe/src/time.ts`.
- Timeline guarda segmentos MANTIDOS, ordenados e sem sobreposição.
- Cortes detectados vivem em `timeline.suggestedCuts` (registro do que foi
  cortado e por quê). Motivos (`reason`): silence (ffmpeg), pause/filler/
  repeat (determinísticos sobre a transcrição, `transcript.ts`) e retake (LLM
  aponta índices de palavras; o servidor converte para tempo). Entram por
  `mergeSuggestions` (dedupe) e são APLICADOS na hora por
  `applySuggestedCuts` (`apps/server/src/pipeline/applyCuts.ts`:
  `applyCutSuggestions` → legenda reagrupada pelo vídeo cortado
  (`regroupBlocks` com `timeline`: o limite conta só palavras que ficam,
  quebra em pausa cortada) → sons dos motions acompanham). Sem aprovação no
  editor: palavra cortada aparece riscada no texto e restaura com ⌫.
  "Cortar" de novo (outro ritmo) desfaz as pausas aplicadas antes
  (`undoAppliedCuts`, não devolve clipe apagado) e mede de novo. Status
  pending só sobra em projeto antigo (botão "Aplicar cortes pendentes").
- Antes de detectar, `refineTranscriptTimings` apara das palavras do Whisper o
  silêncio real do áudio (ele estica palavras sobre pausas). Silêncio =
  silencedetect −35 dB ∪ limiar do próprio clipe (`quietRangesFromLevels`:
  RMS em janelas de 50 ms, entre o fundo p10 e a fala p90) — em sala com
  ruído o limiar fixo não acha nada. Vícios/muletas
  usam contexto (pausa em volta, abertura de fala) + a mesma chamada de LLM das
  retomadas (kind "filler"). Ritmo das pausas: `PAUSE_PACES` (suave/normal/
  acelerado), escolhido no editor e enviado em `smart-cuts`.
- Editor por texto: cortar palavras usa `wordsCutRange` (inclui a pausa
  seguinte); restaurar usa `wordsRestoreRange` + `restoreSourceRange` (só o
  áudio da palavra). Palavras cortadas somem da legenda no render. Palavra
  cortada só EM PARTE (onda nem sempre bate com a fala) continua na legenda:
  `isSourceWordKept` (`time.ts`) mantém se sobra ≥ min(60 ms, metade dela).
- Motions (`recipe.motions`): biblioteca FECHADA (18 tipos) desenhada em
  `packages/video/src/Motions.tsx` (+ `ElementsMotions.tsx`: marcação desenhada,
  gráfico, selo e linhas de velocidade adaptados do Remotion Elements; +
  `ScreenMotion.tsx`: tela cheia com fundo animado — papel, grid, pontos,
  gradiente — que quebra o quadro; modelo `layout` "phrase" (padrão, frase
  palavra a palavra) ou "list" (título + 2–5 `items` entrando um a um,
  `marker` número/check; a IA pede passando items com |); esconde a legenda se `hideCaptions`, no
  máx. 1 a cada 15 s e nada de texto por baixo, regras em `validateComposition`); metadados no **Motion Registry**
  (`packages/recipe/src/motionRegistry.ts`: finalidade, usar/evitar, camada,
  durações, variantes, campos da IA). Tipo novo = schema + manifesto +
  componente + teste; variante nova nunca muda o padrão antigo (projetos
  salvos renderizam igual). Receitas de motion = "combos"
  (`motionCombos.ts`; "recipe" já é a receita de edição): expandidas no
  código em motions com o mesmo `group`. A IA só escolhe tipo/âncora/campos;
  nunca gera código de animação. Âncora no tempo do BRUTO (`sourceId`+`sourceTime`, segue
  os cortes); `durationSeconds` no tempo final. Render usa só `accepted`;
  o editor passa `previewPending` para mostrar sugestões. Posições em % da
  ALTURA (`top`), nunca `padding-top` % (é relativo à largura).
- Creative Planner (`apps/server/src/creative/`): briefing do War lido no
  código (`interpretBriefing`: estilo e proibições), catálogo filtrado
  (`getCandidateMotions`), UMA chamada com Structured Outputs, depois
  `compilePlan` (âncora, params, fatos) e `validateComposition` (densidade e
  camadas por estilo; mesmo tipo solto no máx. ~1/3 da cota). Roda depois
  dos cortes aplicados (projeto antigo com corte pendente: planeja como se
  aplicado, `withPendingCutsApplied`); cortes marcados com ‖ no prompt; `transitionFillers` completa transições
  nas trocas de clipe se a IA puser poucas. Fala que vira lista ("em casos
  de", "esses são os pontos", "3 erros", "primeiro… segundo";
  `detectEnumerations`) põe a tela cheia no catálogo (qualquer estilo, salvo
  proibição), é listada no prompt e a tela cheia em modelo lista entra com
  prioridade máxima na composição. Modelo padrão `gpt-4.1`
  (`CREATIVE_MODEL` troca). Cache por hash em `creative-cache.json` do projeto;
  métricas em `data/creative-metrics.jsonl`. Sem perfil por cliente: só o
  briefing da demanda + estilos globais. O briefing é o MÍNIMO, não o limite
  (prompt): pedidos e proibições valem, e a IA completa a edição (gancho,
  ênfases, câmera, transições, CTA); sem estilo no briefing prefere dynamic.
  Exceção lida no código (`interpretBriefing`: `noCuts`, `captionsOnly`):
  "não quero cortes"/"sem cortes" faz `analyzeAndApply` (análise automática
  e "Analisar e aplicar") pular os cortes; "somente/só/apenas legenda" pula
  também planner, imagens e música (só transcrição + legenda). O botão
  "Cortar" do editor continua cortando (é pedido do operador).
  Docs: `docs/motion-catalog.md` (gerado), `docs/motion-design-guidelines.md`.
- Narração (aba Narração, `NarrationPanel.tsx`, MANUAL, fora da análise
  automática): roteiro + voz (`NARRATION_VOICES` em `narration.ts` da receita)
  + tom (direção de fala) + velocidade (atempo no ffmpeg). `POST
  /api/projects/:id/narration` só gera `assets/narr-<hash>.mp3` (cache pelo
  pedido; OpenAI `gpt-4o-mini-tts`, `NARRATION_MODEL` troca) e não mexe na
  receita: o editor ouve na prévia e "Adicionar à timeline" cria um audioClip
  kind `voice` (trilha Narração) no playhead. `audio.narration` é o fluxo
  antigo (só renderiza projeto velho e tem botão de remover na aba Áudio).
- Trechos de vídeo arrastáveis na timeline (`segmentPointerDown`): arrastar
  muda a ordem na sequência (entra onde o meio passa do meio do vizinho);
  o que vive no tempo do bruto vai junto, overlays/áudio ficam.
- Música e SFX são `recipe.audioClips` (kind music|sfx, start/duration/offset,
  fades relativos ao clipe); helpers em `audioClips.ts`. `audio.music`/`sfx`
  antigos são convertidos por `migrateRecipeData`.
- Música automática (`music.ts`): cada música da biblioteca tem `asset.music`
  (estilo), gerado uma vez por `npm run cli -- library music`
  (`library/analyzeMusic.ts`): medição do sinal no código (`musicFeatures.ts`:
  BPM → andamento, batida/graves/brilho/intensidade como pistas) + `gpt-audio`
  ouvindo 2 trechos com as pistas (energia, humor, gênero, voz, uso; temp 0,
  2ª tentativa se responder sem JSON). Sozinha a IA errava gênero/energia e
  cada fórmula de sinal errava um gênero. O planner descreve a trilha que o
  vídeo pede (`music` na saída → `recipe.musicWant`); `rankMusic` escolhe
  (evita voz cantada) e `suggestMusicClip` põe um clipe music `status:
  "pending"`, `origin: "ai"`, `note` = motivo. Pendente toca só no preview
  (`previewPending`); o render ignora. Painel Áudio: Aceitar / Outra música
  (`swapMusicClip`, próxima do ranking) / Recusar. Trilha já aceita ou posta à
  mão não é trocada. "sem música/trilha" no briefing desliga.
- Legenda de projeto NOVO nasce com `NEW_CAPTION_STYLE` (`schema.ts`: Poppins
  600, sem caixa alta, animação smooth; gravado em `createProject`; é o modelo
  "Suave" do painel). Os padrões do `CaptionStyleSchema` (900, caixa alta, pop)
  valem só para projeto antigo sem o campo: não mudar.
- Legenda com TAMANHO FIXO (contorno 6px): nunca encolher
  a fonte por frase (`autoFit` é obsoleto e ignorado). Frase que não cabe em
  `maxLines` linhas vira partes equilibradas (`paginateWords` em
  `captions.ts`, medida injetada; no render `measureText` só depois de
  `useGoogleFont` devolver pronto), trocadas no tempo da fala.
  `captions.style.animation`: pop (padrão antigo, não mudar), none e os modelos
  suaves smooth/reveal/box/blur (`Captions.tsx`: tudo curva no tempo, destaque
  da palavra com `interpolateColors`, saída em fade antes da próxima parte; no
  box a folga da pílula vale para todas as palavras e entra na paginação).
  Modelos prontos no painel (`CAPTION_MODELS` em `StylePanel.tsx`). Na folga
  depois da última palavra, vale o bloco que começou por último. Bloco no ar
  por quadro = `captionAt` (`captions.ts`): buraco de até
  `CAPTION_BRIDGE_SECONDS` entre duas frases (depois de um corte sobravam 1–2
  quadros vazios; no pop a legenda piscava no MP4) segura a anterior parada.
  Pontuação: o Whisper dá as palavras SEM pontuação e o texto corrido COM;
  `markSentenceEnds` (na transcrição) casa os dois e marca
  `word.sentenceEnd`. `groupWordsIntoBlocks` e o reagrupar depois dos cortes
  fecham o bloco no fim de frase: fim de uma e começo da outra nunca na
  mesma legenda. Transcrição antiga não tem a marca (botão Transcrever refaz).
  `captions.style.blockBy`: "words" (padrão, até `maxWordsPerBlock`) ou
  "sentence" (frase inteira por bloco, teto `SENTENCE_BLOCK_MAX_WORDS`; frase
  longa vira partes pelo `maxLines`). Limite em `captionBlockLimit`, usado
  na transcrição, no reagrupar depois dos cortes e no painel ("Quebrar").
  Duração do bloco: `start`/`end` opcionais (tempo das palavras; null =
  automático, 1ª palavra → última + 0,3 s), via `captionBlockSpan`. Alças nas
  bordas na timeline (`startCaptionDrag`): esticar por cima do vizinho apara
  o vizinho; "Na tela"/"Automático" no painel (o automático solta o vizinho
  aparado junto). Dividir: início no 1º pedaço, fim no 2º.
- Cor de destaque dos motions: `motion.accentColor` > `recipe.motionStyle.
  accentColor` > `captions.style.highlightColor` (`resolveMotionAccent`); só
  #RRGGBB. "Aplicar a todos" = `applyAccentToAll`. A IA não escolhe cor.
- Ajuste de cor por vídeo bruto: `source.color` (`ColorGradeSchema` em
  `color.ts`: exposure/contrast/saturation/temperature; null = original). O
  render aplica filtro CSS brightness→contrast→saturate + camada soft-light de
  temperatura isolada no vídeo (`SegmentVideo`): preview = MP4. Nitidez
  (`sharpness`) = máscara de nitidez em filtro SVG (`sharpenFilter`, raio 2 px
  a 1080; no Player o raio ÷ `useCurrentScale()`, senão some no quadro
  encolhido); modelos e automático não mexem nela. "Automático" =
  `POST /api/projects/:id/color/auto` (ffmpeg signalstats em 7 quadros, faixa
  pc/tv do arquivo → `autoGradeFromStats`, conservador: nunca reduz contraste
  nem saturação); não grava, o editor aplica e o operador salva.
  Cor só de um take: `segment.color` vence a da fonte (`segmentColor`); o
  painel Cor com um trecho selecionado alterna "Este trecho / Vídeo inteiro".
  Copiar/colar ajustes de take (enquadramento, cor, volume, entrada/saída;
  `takeSettings.ts`, guardado no localStorage por `takeClipboard.ts`, vale
  em outro projeto): painel do trecho e botão direito no trecho.
- TUDO que a edição aplica aparece na timeline e é editável/removível: nada
  de efeito escondido lido só pela composição. Template/automação materializa
  itens da receita (motions, audioClips, overlays). Ex.: o zoom nos cortes do
  template Dinâmico são motions de zoom do grupo "punch-in" (`withPunchIn`);
  o antigo `effects.punchIn` é convertido por `migrateRecipeData` e ignorado.
- Som dos motions (`motionSfx.ts`): clipe sfx comum em `audioClips` com
  `motionId` — o operador move, troca, muda volume ou apaga sem mexer no
  motion. Estilo pelo tipo/variante (`sfxStyleFor` → `SFX_STYLES`, nomes da
  biblioteca; sem IA). Só efeitos rápidos e dinâmicos: impacto grave/longo
  (Deep Hit, BOOM) nunca entra sozinho; zoom punch usa whoosh rápido. `applyMotionSfxRules(antes, depois)` roda em todo
  `commit` do editor: motion apagado/recusado leva o som, motion que mudou de
  lugar (arrasto/corte) leva o som com a mesma distância, motion recém-aceito
  ou inserido ganha som se `motionStyle.autoSfx`. Zooms "punch-in" não têm som.
- Split e enquadramento (`framing.ts`): overlay `split-bottom`/`split-top`
  ocupa uma metade e, enquanto está ativo (`activeSplitAt`), o vídeo
  principal vai para a outra metade (não fica escondido atrás). `framing`
  {x,y,zoom} (object-position + scale, só em mídia cortada/cover) existe no
  overlay, na fonte (vídeo principal, vale em todos os trechos dela) e no
  trecho (`segment.framing`, vence o da fonte: `segmentFraming`; dividir/
  cortar leva para os dois pedaços). Painel do trecho (`SegmentPanel`).
  Espelhar = `framing.mirror` (ausente = original; segue a mesma cascata):
  `framingStyle` vira pelo centro e "esquerda/direita" vale para a imagem
  espelhada; sticker (sem enquadramento) usa `mirrorStyle`. Centralizar
  não desfaz o espelhar.
- Áudio mono (chave na aba Áudio → Fala, para vídeo que chega com o som de um
  lado só): `POST /api/projects/:id/mono` (`pipeline/mono.ts`) mede esquerda,
  direita e a soma (`pickMonoSide`: um lado ≥ 10 dB mais fraco, ou lados que se
  cancelam, = usa só o lado bom, no volume original; senão média) e grava
  `mono-<source>.m4a` em `source.mono` {file, enhanced, from}; o bruto não
  muda. `audio.useMono` liga/desliga sem refazer. Com "Tratar", o tratamento é
  refeito sobre o mono (`mono.enhanced`), em qualquer ordem. Quem decide o som
  que toca é `sourceAudioFile` (`monoAudio.ts`), igual no preview e no MP4.
- Extrair áudio (botão direito num trecho ou overlay de vídeo):
  `POST /api/projects/:id/extract-audio` (`pipeline/extractAudio.ts`, m4a em
  `assets/audio-<hash>`) → `withExtractedAudio`: clipe sfx alinhado e o
  trecho fica `muted` (religa no painel do trecho).
- Linha de volume (`VolumeLine` em `Timeline.tsx`) em todo clipe de áudio:
  arrastar = `audioClip.volume` ou `segment.volume` (0–150%, `MAX_VOLUME`,
  × `originalVolume`). Acima de 100% o Player só toca igual ao MP4 porque todo
  `<Audio>`/`<OffthreadVideo>` usa `useWebAudioApi` (fixo: ligar e desligar
  deixa o elemento mudo). Altura em dB (`volumeToLine`/`lineToVolume`,
  −40 dB…+3,5 dB; 100% fica um pouco abaixo do topo), Shift fino, duplo
  clique 100%. Painel Áudio: "Volume de todos" os efeitos sonoros e, com
  vários áudios selecionados na timeline, um volume para todos eles.
- Tratar áudio (`pipeline/enhance.ts`): mede grave/médio/agudo da voz
  (`measureVoiceBands`, volumedetect por banda) e equaliza para o equilíbrio
  de referência (`voiceEqGains`, conservador), depois passa-alta 80 Hz,
  redução de ruído, compressor leve, de-esser e loudnorm −14 LUFS.
  AbsoluteFill do Remotion fixa height 100%: metade precisa de height "50%".
- Camadas da timeline (`mediaRules.ts`): áudio só em trilha de áudio
  (Música, Efeitos, Áudio do vídeo), nunca com vídeo/texto; vídeo de overlay
  sai sem som. Arquivo solto do computador vai pela `dropTarget` (áudio →
  Música/Efeitos mesmo se solto em cima do vídeo; vídeo → clipe da sequência,
  som na trilha do vídeo, ou overlay se solto em Overlays; imagem → Overlays).
  Limites `UPLOAD_LIMITS` (vídeo 3 min/1 GB, áudio 5 min/40 MB, imagem 20 MB)
  checados no editor antes de subir e de novo no servidor (`checkClipUpload`).
- Transições (`transitions.ts`, kind `transition`): 4 modelos fixos da
  biblioteca (luz, queima, glitch, papel; a varrida saiu e vira luz em
  `migrateRecipeData`), cada um ≤ 1,3 s com som
  próprio. Sempre num corte (`snapToCut`, ±1,5 s da palavra, centralizada),
  máx. 3 por vídeo, ≥ 10 s entre elas, fora dos 1,5 s das pontas
  (`validateComposition`). Planner só oferece se os arquivos existem no
  catálogo; render pula (onError) se faltarem. O vídeo da transição toca
  mudo: o som é um clipe sfx comum, e TODA transição tem o seu
  (`ensureTransitionSfx`, mesmo com `autoSfx` desligado): roda em todo
  commit, no planner, ao abrir o projeto e antes do render; som segue o
  status da transição (sugestão → som pendente, só no preview). Trocar o
  modelo no painel aceita a transição e troca o som pelo do modelo novo; o
  som pode ser escolhido à mão ("Som da transição", sem lixeira).
- Ilustração (`illustration.ts`, kind `illustration`): imagem gerada na
  API de imagens da OpenAI (`gpt-image-2`, `ILLUSTRATION_MODEL`/`ILLUSTRATION_QUALITY`
  trocam; padrão medium), SEMPRE 1:1 em 1K (1024×1024), estilo colagem de papel
  fixo em `illustrationPrompt` (a IA só descreve O QUE desenhar: slot text →
  `subject`). Máx. 3 por vídeo, ≥ 8 s entre elas. Geração em
  `creative/illustrate.ts` (um POST, a imagem vem em base64 e vai para
  `assets/illus-<hash>`, cache por descrição em `illustrations.json`, teto de
  12 por projeto) via `POST /api/projects/:id/illustrations` ou
  `cli illustrate`. Fora do plano de motions (`getCandidateMotions` exclui;
  replanejar não apaga imagem pendente). `analyzeAndApply` (Analisar e
  aplicar + análise automática) gera 2 (`AUTO_IMAGES`) no fim, só se o
  projeto ainda não tem nenhuma ilustração e com `OPENAI_API_KEY`; falha
  não derruba a análise. Mais imagens pelo botão "Sugerir imagens"
  (`creative/illustrationPlanner.ts`, `POST .../illustrations/suggest`:
  1 chamada de IA escolhe os pontos-chave → `compilePlan` +
  `validateComposition`/`mergeMotionSuggestions` com `onlyKinds:
  ["illustration"]`, que não mexem nas outras sugestões pendentes → imagens
  geradas em paralelo, entram pendentes já com a imagem) ou pelo "Gerar
  imagem" do painel. A imagem tem prioridade sobre motions que ainda são
  SUGESTÃO da IA (`placeIllustrations`: as duas IAs escolhem as mesmas
  ideias-chave e a imagem, na camada de texto, era sempre recusada); a
  sugestão no caminho sai com o combo; aceito/manual nunca sai. Resultado
  (entraram, saíram, recusas) no log do servidor e em `creative-metrics`. Sem `params.image` não entra no MP4 (o Player mostra um
  cartão "ainda não gerada"). "Trocar por arquivo…" no painel troca a
  imagem por uma do computador sem apagar o motion.
  Fundo: `params.background` (plano de fundo da biblioteca em tela cheia atrás
  do cartão; fundo + cartão entram subindo e saem descendo). Toda ilustração
  nova nasce com o BG-3 (`ILLUSTRATION_DEFAULT_BACKGROUND`, via `defaults`/
  `fromSlots` do registry); o editor troca ou tira no campo "Fundo" do
  painel. Sem o campo (projeto antigo) = só o cartão, como antes; null = sem fundo.
- Densidade (`validateComposition`): câmera (zooms, inclusive punch-in),
  transições e ilustrações não contam na cota de motions por janela de 10 s
  (têm regras próprias; a ilustração ainda respeita a camada ocupada).
  Transições e ilustrações também ficam fora da cota total do estilo.
- Controle das imagens geradas: galeria no painel de Motions
  (`IllustrationGallery.tsx`; `GET/DELETE /api/projects/:id/illustrations`):
  reaproveitar sem gastar crédito (inserir no playhead, trocar na selecionada),
  variação, apagar só fora de uso (apagada segue contando no teto;
  `ILLUSTRATION_MAX_PER_PROJECT`, padrão 12).
- Análise automática (`creative/autoAnalyze.ts`): subir os brutos (demanda ou
  avulso; "Criar em branco (sem IA)" nos Projetos manda `ai=off` e pula,
  a timeline começa só com os clipes em sequência) dispara no servidor transcrição → cortes aplicados (com a IA das
  retomadas) + legenda reagrupada → plano de motions → 2 imagens (motions e
  imagens pendentes), em fila (1 projeto por vez). Andamento em
  `analysis.json` do projeto (`GET /api/projects/:id/analysis`; também em cada
  vídeo da demanda); o editor acende a seta da etapa e recarrega a receita no
  fim. Substitui o antigo Diretor IA (que aplicava cortes de silêncio,
  música, narração e título sem revisão).
- Render e temporários (`render/bundle.ts`): UM bundle do Remotion por
  processo (`getServeUrl`, aquecido na subida), mídia por link (Linux:
  symlink do Remotion; Windows: junção nossa — o Remotion copiaria media/
  inteira, 12 GB ≈ 1 min; `fs.rmSync` apaga só a junção), CLI apaga no
  `finally` (`releaseBundle`), órfãos (`.vision-owner` com PID morto, ou
  `remotion-*` > 2 h) apagados na subida e no `retention`. Fila = 1 render por
  vez (`render/queue.ts`): projeto que já espera na fila devolve o mesmo job
  (a receita é lida quando começa); renderizando, aceita só mais um. O editor
  mostra "Na fila: N antes" (`ahead`), retoma o job ativo ao reabrir
  (`GET /api/projects/:id/render-job`) e avisa job perdido (404 = servidor
  reiniciou). "Cancelar renderização" (`POST /api/render-jobs/:jobId/cancel`,
  `cancelRender`): na fila sai na hora; renderizando, `AbortSignal` →
  `makeCancelSignal` do Remotion, job fica `canceling` até parar e vira
  `canceled`; os outros da fila seguem. Render cancelado ou que falhou apaga o
  MP4 incompleto (o envio ao Drive pega o render mais recente da pasta).
  Antes, esperar na fila aparecia como "Renderizando 0%" e o
  clique de novo enfileirava o mesmo vídeo várias vezes. Render recusa com < 3 GB livres.
  Chrome que não abre a tempo ("while setting up the headless browser": a VPS
  chegou a travar por instantes no host do provedor, com o projeto bom):
  limite de 90 s (`renderTimeoutMs`, `RENDER_TIMEOUT_MS`) em selectComposition
  e renderMedia e 1 nova tentativa automática (`withBrowserRetry`); erro do
  projeto não repete; esgotado, a mensagem sai em português. Nunca chamar `bundle()` direto. Se a
  junção falhar, o bundle é uma CÓPIA de media/ da hora em que nasceu: antes
  de cada render `syncBundleMedia` copia o que a receita usa e é novo
  (`recipeMediaFiles`). Velocidade (`renderJob.ts`, medida NA VPS, 4 vCPU
  de 2 GHz): x264 `veryfast` (`renderX264Preset`: o medium comia ~1 núcleo
  do Chrome; mesma imagem, arquivo menor) + abas = núcleos até 8
  (`renderConcurrency`) = −27%. Um Chrome tira a foto de um quadro por vez
  (teto ~13 fps até com quadro vazio), então lá o limite é CPU por núcleo;
  2 Chromes em pedaços, `gl` (swangle/swiftshader/egl), `jpegQuality`,
  threads de extração, `toneMapped` e o `<Video>` do `@remotion/media` não
  ganharam. Windows: Chrome na GPU (`renderGl` = angle, −20–27%). Testar
  render na VPS sem mexer no serviço: `renderToFile` (saída fora do
  projeto). Imagem no render: nunca `<Img onError>` do Remotion
  (não libera o delayRender no erro e trava até o timeout); ver
  `useImageGate` em `IllustrationMotion.tsx`. Player do editor com
  `numberOfSharedAudioTags` 32 (`PlayerPanel.tsx`): cada trecho tem seu
  `<Audio>` montado 3 s antes; com muitos cortes curtos + música + sons o
  padrão (5) estoura e o Player quebra (⚠️).
- Preview leve (`pipeline/previewProxy.ts`): cópia 720p ~1 Mbps (keyframe
  1 s, faststart, mesmos tempos de quadro, mesmo filtro de cor do formato de
  trabalho) de cada bruto em `proxy/<nome>-<carimbo>.mp4`, SÓ para o Player
  (`mediaProxies` em `VisionComposition`; o render nunca passa e lê
  `source.file`). Gerada na fila (1 por vez) no upload e ao abrir o editor
  (`GET /api/projects/:id/preview-proxies`, o editor pergunta até ficar
  pronta); HDR e bruto já leve não ganham cópia. Chave "Preview leve" no
  Viewer (localStorage). Cópia com carimbo = cache `immutable`; biblioteca
  1 dia; brutos revalidam. `requireAuth` guarda o usuário 30 s
  (`forgetSessions` em toda mudança de usuário): cada pedaço de vídeo ia ao banco.
- Formato de trabalho: na entrada (`createProject`, clipe inserido) e antes do
  render, vídeo de câmera (10 bits, 4:2:2, faixa 0–255, HEVC, >1920 px, áudio
  PCM) vira H.264 8 bits 4:2:0 BT.709 16–235 ≤1920 px + AAC
  (`pipeline/normalize.ts`; original fica como `original-*`, a limpeza apaga
  os dois). Sem isso o navegador e o render do Remotion decodificam o mesmo
  arquivo com brilho diferente (render saía mais escuro). Celular comum passa
  direto. HDR (HLG/PQ) fica como está. Na ENTRADA (`toMp4`: upload, clipe
  inserido, edição automática) todo recipiente que não é MP4 (MOV do iPhone…)
  vira MP4: já no formato e ≤ 8 Mbps só troca de caixa, senão reencoda
  (HDR → SDR; MOV do iPhone 11,6 → 5,5 MB). x264 veryfast/crf 20 (o antigo
  superfast/crf 18 saía maior que o HEVC original). O render não converte
  MOV de projeto antigo. CLI: `npm run cli -- normalize <id>`.
- Posição livre (arrastada no preview): `placement` {x,y} = centro do elemento
  em % da largura/ALTURA, em `captions.style`, overlays e motions (null = layout
  padrão). Render marca o elemento com `data-vision-drag` (`Positioned.tsx`);
  o editor desenha as alças em `DragLayer.tsx` e grava via `setPlacement`.
- Tamanho (painel + alça no canto do selecionado no preview, `resizeTarget`
  em `positioning.ts`): legenda → `fontSizePx`, texto livre →
  `titleStyle.fontSize`, sticker → `scale`, motion de camada texto/elemento →
  `motion.size` (`motionResizable`; câmera e tela cheia não). `size` vira CSS
  `zoom` no elemento `data-vision-drag` do motion (`Motions.tsx`): cresce sem
  sair do lugar do layout e sem mexer na animação. Padrão 1 = render antigo.
- Texto livre (headline, aviso): overlay `kind: "title"` com `titleStyle`
  (fonte — null = a da legenda —, tamanho, peso, caixa alta, alinhamento,
  cor, contorno, faixa atrás por linha, largura máx.; padrões = título
  antigo). Fonte e peso: `FontFields.tsx`, o mesmo seletor da legenda. À parte da legenda: aba
  "Texto" (`TextPanel.tsx`), trilha própria "Textos" logo acima de Overlays,
  fora da regra de camada (`lanes.ts`: convive com outros textos e com as
  mídias, sobrepostos descem de sub-linha). O painel de Overlays só tem mídia.
- `recipe.layerOrder` empilha as camadas visuais (primeira = na frente); a
  composição e a timeline seguem essa ordem.
- Uma camada nunca tem dois itens ao mesmo tempo (`lanes.ts`): cada LINHA de overlay de mídia
  (`overlay.track` 0…`OVERLAY_MAX_TRACK`, padrão 0; a de cima fica na frente
  no render e no split; fundo + transição em linhas diferentes) e música.
  Overlay NOVO que cai em cima de outro sobe para a primeira linha livre
  naquele tempo (só anda no tempo se todas estiverem ocupadas); na timeline
  arrastar na vertical troca de linha (só para linha livre), sempre com
  uma linha vazia em cima. `enforceLanes(antes,
  depois)` roda em todo `commit` do editor (antes do som dos motions): item
  novo ou que MUDOU DE LUGAR e caiu em cima de outro vai para o espaço livre
  mais perto (combo anda inteiro); sem espaço, a mudança é desfeita. Item
  que não mudou fica (corte e edição de texto nunca empurram nada). Bordas
  arrastadas param no vizinho (`edgeLimits`). Motions ficam FORA dessa regra
  (pedido do operador): dois na mesma camada ao mesmo tempo podem; na
  timeline cada camada em uso tem sub-linhas e o sobreposto desce
  (`packRows` por camada). A IA continua com as regras de
  `validateComposition`. Zooms de câmera (`isVideoEffect`, camada
  camera, inclusive punch-in) ficam na trilha "Efeitos de vídeo", logo abaixo
  do vídeo; efeitos sonoros PODEM tocar juntos (o som
  acompanha o motion) e só descem para sub-linhas (`packRows`).
- Menu do botão direito na timeline + Ctrl+C/X/V/D (`clipboard.ts`:
  `copyItems`/`pasteItems`/`splitItemAt`, por chave "tipo:id" do
  `data-sel`): recortar, copiar, colar no instante clicado (Ctrl+V: no
  playhead), duplicar logo depois, dividir aqui, apagar, aceitar/recusar
  sugestão. Colado vira aceito; combo colado ganha grupo novo; som colado se
  solta do motion. Ações em `timelineAction` (`Editor.tsx`); seleção única é
  exclusiva entre trecho/áudio/overlay/motion. Dividir (menu e lâmina C) vale
  para TODO item: trecho, áudio, overlay/texto, motion (o 2º pedaço ancora no
  corte) e bloco de legenda (cada palavra vai para o lado do meio dela).
  A cópia também vai para o localStorage (`timelineClipboard.ts`): colar em
  outra aba ou em OUTRO projeto. De outro projeto, trechos de vídeo não vão
  (são os brutos de lá) e os arquivos de `media/projects/<outro>/` são
  copiados para este (`POST /api/projects/:id/import-assets`,
  `assetImport.ts`: `assets/imp-<hash>-<nome>`) antes de colar.
- B-roll (overlay de vídeo): `overlay.mediaStart` = de onde o arquivo começa
  (campo "Trecho do vídeo"; aparar a borda esquerda anda junto,
  `overlayMediaStartForTrim`). Dividir: o 2º pedaço continua de onde o 1º
  parou (`overlayMediaAfter`, com o loop), não volta ao início.
- "Aplicar nos outros vídeos" (barra do topo, vídeo de demanda com 2+
  vídeos; `ApplyLookDialog.tsx`): `takeProjectLook`/`applyProjectLook`
  (`projectLook.ts`) levam legenda (estilo, posição, quebra: reagrupa os
  blocos do outro), ordem das camadas, música (troca a do outro, cortada na
  duração dele), volumes (fala e efeitos) e cor/som dos motions. Cortes,
  motions e o texto das legendas não vão. `GET /api/projects/:id/siblings`
  (outros vídeos com projeto) e `POST .../apply-look` (lê a receita GRAVADA;
  o editor salva antes; pula vídeo com análise rodando; arquivos de outro
  projeto copiados com `withImportedFiles`).
- Vários itens (retângulo no fundo vazio ou Shift/Ctrl+clique,
  `selection.ts`): Delete/menu agem em todos; arrastar QUALQUER um leva o
  grupo inteiro (`moveTimelineItems`, um Ctrl+Z desfaz). Com trecho na
  seleção, os trechos mudam de lugar na sequência como um bloco e legenda e
  motions deles vão grudados (tempo do bruto); overlays, textos, áudio e
  motions de outros trechos selecionados andam o deslocamento real do bloco.
  Sem trecho, o grupo anda livre no tempo final e para inteiro na borda
  (legenda sozinha não anda: é presa à fala). Clique sem arrastar num item
  do grupo seleciona só ele.
- Entrada e saída (`ElementAnimSchema`: efeito da biblioteca fechada
  `ANIM_EFFECTS` + duração + curva `EASINGS`; contas em `animations.ts`,
  `animAt`): `enter`/`exit` no trecho de vídeo (aba Mídia ao clicar no
  trecho, `SegmentPanel.tsx`), no overlay e no texto (null = padrão antigo do
  layout: pop do sticker, entrada do texto, corte seco). Render por
  `useElementAnim` + `withAnim` (`packages/video/src/anim.ts`). Dividir ou
  cortar um trecho/overlay deixa a entrada no 1º pedaço e a saída no último
  (`segmentHead`/`segmentTail`). Áudio: `fadeInCurve`/`fadeOutCurve` (linear =
  fade antigo; a curva vale para o movimento do volume). Na timeline, rampas
  em diagonal no começo/fim do bloco (`Ramps`) mostram entrada/saída e fades.
- Ação do servidor que lê a receita gravada (Tratar áudio, narração, passos
  do topo) grava antes as edições não salvas (`saveIfDirty`); o áudio
  tratado entra por `serverPatch` sobre a receita atual (edição feita
  enquanto o servidor trabalhava não some).
- Salvamento automático (`Editor.tsx`): `AUTOSAVE_MS` (1,5 s) depois da
  última mudança, nunca com `busy` (passo do servidor). Todo PUT da receita
  passa por `persist` (fila: um por vez, na ordem; só marca "Salvo" se nada
  mudou durante o envio) — Ctrl+S, `saveIfDirty`, render. Aviso ao fechar a
  aba com algo pendente; sair do editor grava na saída.
- Caminhos de mídia na receita são relativos à raiz do repo com "/". O dir
  `media/` é servido como raiz estática (publicDir no render); componentes usam
  `mediaSrc()` que remove o prefixo `media/`.
- NUNCA gravar JSON com BOM (PowerShell `Set-Content -Encoding utf8` gera BOM e
  quebra o bundler do Remotion) — usar o Write tool ou Node.

## Demandas do War (`apps/server/src/demands/`)

- Entrada única `POST /api/webhooks/war` (header `x-webhook-secret`); separa
  por `event`: demanda completa (sem event), `demanda.status`, `demanda.nota`.
  Só `tipo === "video"`. Saída para o War usa `x-api-key` (mesmo
  `DEMANDAS_WEBHOOK_SECRET`). Entrada NUNCA dispara saída (evita loop).
  Payload só muda o campo que TRAZ (`demandFromPayload` em `warPayload.ts`):
  ausente = mantém (status/nota/reenvio parcial nunca apagam título,
  briefing, links de clipes do `raw` nem trocam o cliente); presente vazio =
  apagado no War (ex. prazo). Status de demanda desconhecida cria um
  esqueleto ("Sem título") que o payload completo preenche depois.
- Cliente = `clientId` do War (estável); sem ele, `nome:<slug>`, migrado quando o
  id aparece. Demanda = `id` do War. Nota = `criadoEm` (identidade nos dois lados).
- Uma `DemandVideo` por unidade de `quantidadeVideos`, ligada a um projeto;
  entrega no Drive como "Título NN.mp4" (re-render substitui o arquivo).
- "Começar edição" abre `StartVideoPanel` logo abaixo da linha do vídeo:
  brutos (`ClipDropzone` + `ClipQueue`, os mesmos dos Projetos; limites de
  `UPLOAD_LIMITS` no navegador e `checkClipUpload` na rota) e o briefing do
  War editável. O editado vai só para `recipe.briefing` desse projeto; a
  demanda e o War não mudam.
- Apagar demanda (lixeira no topo da demanda, SÓ admin/superadmin;
  `DELETE /api/demands/:id`, 403 para editor): apaga demanda, vídeos,
  eventos, notificações (`store.deleteDemand`) e as pastas dos projetos dela.
  Recusa com 409 enquanto um vídeo baixa, analisa ou renderiza. O War não é
  avisado; o id vai para o setting `deleted-demands` e `handleWarWebhook`
  ignora qualquer payload com ele (status/nota/reenvio não ressuscitam).
- "Recomeçar" (vídeo que já tem projeto): modal de confirmação → o mesmo
  `StartVideoPanel` com o briefing da demanda → `restart=1` na rota do
  projeto. O servidor cria o novo e só então apaga a pasta do antigo
  (recusa com 409 se a análise ou um render dele está na fila); a entrega
  volta a pendente e o arquivo do Drive é substituído na próxima.
- Formato novo do War: `videos: [{ numero, titulo, driveClipes }]` (1–5,
  `quantidadeVideos` = tamanho; `driveMateriais` vazio). `videos: []` =
  demanda antiga (`driveMateriais` como antes). Lido do payload guardado
  (`demand.raw`) por `videoItemsFrom` (`autoEditRules.ts`), sem coluna nova;
  a tela mostra título e "pasta de clipes" por vídeo.
- Edição automática (`demands/autoEdit.ts`, SÓ com `VISION_AUTO_EDIT=on`,
  a VPS; dev no mesmo banco nunca baixa sozinho): o webhook arma
  (`armAutoEdit`) cada vídeo com pasta e sem projeto para 10 min depois do
  pedido (`VISION_AUTO_EDIT_DELAY_MIN`). Fila de 1 vídeo por vez, tick de
  1 min, espera render terminar (`renderBusy`); `claimAutoEdit` (update
  condicional) impede dois processos no mesmo vídeo. Lê a pasta no Drive
  (subpastas até 3 níveis), `planClips`: só vídeo, ordem natural do caminho
  (C0002 antes de C0010), limites do envio manual, máx. 20; pasta vazia ou
  arquivo mexido há < 3 min = tenta de novo (desiste depois de 12); disco <
  3× os brutos + 3 GB = espera. Baixa em stream para o tmp, confere a
  duração, `createProject` com o briefing da demanda, `recordWork` start
  como "Vision" e espera `startAutoAnalysis` (agora devolve promessa).
  Estado em `demand_videos.auto` (jsonb: status waiting/downloading/
  analyzing/done/error, stage, arquivos usados e de fora, `fingerprint` =
  sha1 do recipe.json entregue); notificação no fim. Reinício: baixando
  volta para a fila, analisando retoma. "Preparar agora"/"Tentar de novo"
  na linha do vídeo (`POST /api/demands/:id/videos/:index/auto`; sem a
  variável roda só aquele vídeo no processo). "Começar edição" à mão vale
  (recusa só enquanto baixa) e zera `auto`/`manual_edit`.
  Alteração manual: middleware em `/api/projects/:id` (não-GET, com
  usuário, fora activity/render/deliver) → `noteProjectWrite`: recipe.json
  diferente do `fingerprint` = grava `manual_edit` {firstAt, lastAt, by}.
  A tela mostra "Editado pelo Vision · data" e "sem alteração manual" ou
  "alterado por X · última data". Colunas ausentes (42703): o resto da
  linha grava igual e a automação não roda (bloco novo de `db/vision.sql`).
- Painel do dia (`#/painel`, SÓ superadmin: link no menu e
  `GET /api/dashboard/day?date=` com 403 para os outros): `buildDayReport`
  em `demands/dashboard.ts`, função pura sem tabela nova. Dia no fuso
  `VISION_TZ` (padrão America/Sao_Paulo; a VPS roda em UTC). O dia escolhido
  vale para o que aconteceu nele (novas, edições iniciadas = `createdAt` do
  projeto, vídeos entregues = `deliveredAt`, concluídas = evento para o
  status final, entradas por status, quem mudou status/comentou pelo
  Vision); abertas, atrasadas e pontos de atenção são sempre "agora" (o
  banco só guarda o estado atual). Médias (prazo criação→último vídeo
  entregue, tempo de edição, % no prazo) nos 30 dias até o dia.
- Autoria no painel (Hoje: iniciadas e entregues): `authorResolver` em
  `dashboard.ts`. Começou = Vision (`video.auto` ou start "Vision" sem
  usuário) ou a pessoa do evento start; editou = tempo no editor ≥ 1 min
  (`EDITOR_MIN_SECONDS`, quem mais editou primeiro) + `manualEdit.by`.
  Projeto de antes do registro mostra "sem registro".
- Presença (`presence.ts`, ícones na barra do topo da home e do editor,
  `PresenceBar` em `ui/presence.tsx`): cada aba manda `POST /api/presence`
  {tabId, view, projectId|demandId, active} a cada 20 s, ao trocar de tela e
  ao voltar a mexer; resposta = quem está online, onde (título da demanda ·
  vídeo NN) e se está em uso (aba visível + mouse/teclado em 2 min ou mídia
  tocando). Só na memória do processo, aba some sem batimento em 90 s ou na
  hora com `sendBeacon` em `/api/presence/leave`. Todo usuário vê todos; no
  editor, quem está no mesmo vídeo ganha anel de aviso.
- Painel → Desempenho (só superadmin; aba padrão, a antiga vira "Hoje"):
  `GET /api/dashboard/performance?from&to&user` → `buildPerformanceReport`
  (`demands/performance.ts`, pura, testada). Tempo REAL de edição =
  batimentos do editor (`useEditTracker`: aba visível + mouse/teclado nos
  últimos 2 min ou preview tocando; envia a cada 60 s em
  `POST /api/projects/:id/activity`; o servidor limita pelo tempo entre
  batimentos da pessoa, `clampBeat`: duas abas não somam em dobro) em
  `vision.edit_activity` (pessoa × projeto × hora). Marcos em
  `vision.work_events` (`tracking.ts`, nunca derrubam a ação): start
  (projeto criado), render (fila, com duração), deliver, due-date (webhook
  quando a demanda ganha data; demandas antigas: 1º payload com dueDate no
  histórico, uma vez por processo). Tabelas ausentes (42P01) = painel avisa e
  o resto segue. Medição só vale daí em diante (`trackingSince`: antes
  aparece tracejado e fora das médias). Filtro por pessoa: tempo/renders pelo
  autor; entregas/demandas pelo dono do projeto (quem mais editou).
- BANCO COMPARTILHADO com outro sistema: o Vision só existe no schema `vision`
  (`db/vision.sql`, aplicado à mão; nunca `supabase db push`) e conecta como
  `vision_app` (`VISION_DATABASE_URL`), que só lê/grava dados nesse schema.
  Nunca usar service role nem tocar em `public`/outros schemas; SQL sempre
  qualificado `vision.<tabela>`. Mudança de tabela = novo bloco idempotente em
  `db/vision.sql`. Sem a variável, `store.ts` usa `data/demands-db.json`
  (fora de `media/`, que é público).

## Comandos

- `npm test` — testes do schema/tempo (vitest)
- `npm run cli -- ingest|transcribe|silence|smart-cuts|cuts|motions|render` — pipeline via CLI
- `npm run cli -- db-check` — confere a conexão `VISION_DATABASE_URL` (só leitura)
- `npm run cli -- user add|list|passwd|disable` — acessos (login próprio em
  `vision.users`, sessão em cookie assinado e amarrado à senha; `src/auth.ts`
  protege API e media/, só o webhook do War fica aberto). Papéis superadmin >
  admin (só editores) > editor; regras em `src/users.ts` (tela Usuários).
- `npm run cli -- analyze <id>` (Fast Path com tempos) · `motions <id>`
  (só o planner) · `motion-sheet --out x.png` (folha de contato visual,
  render headless) · `motion-catalog` (regenera o catálogo)
- `npm run cli -- retention [--dry-run] [--project id]` — limpeza de brutos e
  renders antigos; automática só com `VISION_RETENTION=on` (nunca em dev)
- Type-check: `npx tsc -p <pacote>/tsconfig.json`

## Estado / roadmap

- Fase 1 em andamento: pipeline CLI pronto; falta UI (timeline 3 trilhas +
  Remotion Player) em `apps/web`.
- Fase 2 (NÃO implementar sem pedido): imagens/efeitos sonoros/split screen,
  templates por cliente, fila em lote, multi-usuário.
- Transcrição usa Whisper API (`whisper-1`, `timestamp_granularities: word`);
  requer OPENAI_API_KEY no `.env`.
