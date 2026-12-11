# Fatecast — Blueprint & Especificação Técnica

> [!IMPORTANT]
> **Alvo Técnico:** Módulo independente (standalone) com **lock-in deliberado** em **Foundry VTT v14** (`minimum: "14"`, verificado em `14.370`) e **Tormenta20** (`1.6.6–1.6.7`), estruturado nos moldes de `lorekeeper`, `proscenium` e `paragon` (Vanilla ES Modules, zero bundler, `node:test`, `Makefile`, `.github/skills/`).

---

## 1. Visão Geral & Identidade

- **Nome:** **Fatecast** (`id: "fatecast"`)
- **Propósito:** Ferramenta para o Mestre de Tormenta20 solicitar testes de **Perícia**, **Atributo** e **Resistência** em modo **Chat** ou **Popup cinematográfico estilo Baldur's Gate 3**, seguindo as regras oficiais de **Tormenta20 — Jogo do Ano (JDA)**.
- **Princípios de Arquitetura (pós-review adversário):**
  1. **GM como única autoridade:** clientes enviam apenas *intenção* via `CONFIG.queries` (`User#query`); o GM valida remetente, ownership (inclusive em `TokenDocument` sintético), fase e idempotência (`sessionId`, `phase`, `attemptId`), e avalia **um único `Roll`** por tentativa.
  2. **Confidencialidade por projeção:** quando `hiddenDc` está ativo, `dc`, `margin`, `success`, `autoOutcome` e `groupSummary` **nunca** entram no payload enviado a jogadores (nem em `world` settings, nem em flags públicas de `ChatMessage`, nem em áudio condicional).
  3. **Um único motor para duas vistas:** Chat e Popup BG3 são apresentações da **mesma sessão autoritativa**.

---

## 2. Modos de Teste (Regras Oficiais T20 JDA)

| Modo | Regra T20 JDA | Comportamento no Fatecast |
|---|---|---|
| **Individual (1..N PJs)** | `1d20 + Perícia/Atributo` vs CD (ou aberto `dc: null`) | Cada PJ é avaliado isoladamente (sem `groupSummary`). Com vários PJs no Popup, cada jogador alvo recebe um Popup cinematográfico pessoal focado nos próprios PJs; Mestre e espectadores acompanham tudo pelo card de Chat. Suporta atributo alternativo via `prepareSkill` (sem mutar ficha) e bloqueio/aviso de *Somente Treinado* (`skill.st && !skill.treinado`). |
| **Resistência (Atalho)** | `fort`, `refl`, `vont` (chaves reais do `tormenta20` 1.6.7) | Atalho de 1 clique (individual ou grupo). 20/1 natural são sempre sucesso/falha automática. |
| **Grupo (Esforço Individual)** | N PJs contra a mesma CD | Critérios: `individual`, `majority` (maioria estrita `> 50%`, excluindo pulados/AFK) ou `all` (todos elegíveis; conjunto vazio nunca retorna sucesso por vacuidade). |
| **Teste com Ajuda (2 Fases)** | Ajudantes rolam contra **CD 10**: `+1` no sucesso e `+1` extra a cada `+10` (`10–19=+1`, `20–29=+2`…) | **Fase 1:** Ajudantes finalizam (ou são pulados pelo GM) e os bônus congelam. **Fase 2:** bônus encaixam nos slots do Líder antes da rolagem principal. |
| **Teste Oposto** | Dois lados (PJ vs NPC ou PJ vs PJ) | Desempate T20: maior bônus estático vence; empate técnico invalida ambas as tentativas e abre rodada de desempate (com saída manual do GM). |
| **Teste Estendido (Complexo)** | Atingir `targetSuccesses` antes de `maxFailures` (padrão **3**) | Tracker persistente/minimizável derivado de um **log ordenado de eventos** (congela no primeiro limiar atingido; permite variar PJ e perícia por etapa). |

---

## 3. Entrega, Popup BG3, Temas & Áudio

### 3.1. Modo Chat *(Ritmo Rápido)*
- Card operacional no chat (`renderChatMessageHTML` — `HTMLElement`, zero jQuery) com botões de rolar para donos dos atores alvo. Como jogadores não editam mensagens do GM, toda atualização ao vivo passa por `CONFIG.queries` → GM atualiza o card.

### 3.2. Modo Popup BG3 *(Cinematográfico)*
- `HandlebarsApplicationMixin(ApplicationV2)` com **`PARTS`** e `render({ parts: [...] })` para atualizar subcomponentes sem reiniciar animações CSS ou inputs ativos.
- Modo espectador minimizável/não-bloqueante para não travar a mesa.
- **Cadência em 4 tempos:** Abertura → Preparação (slots) → Rolagem & Empilhamento animado de bônus → Veredito (ou *"Resultado Registrado"* em tom/áudio neutro quando `hiddenDc` estiver ativo).
- **Temas (`--fc-*`):** *Dark Fantasy / Pergaminho & Ouro* (padrão) e *Nativo Foundry v14 / Tormenta20* (configurável por cliente).
- **Áudio:** bundle leve CC0 (`.ogg`/`.webm`) em `assets/sfx/` com atribuição de licença, overrides nas settings e mute individual por cliente. Nenhuma transição de estado espera áudio terminar.

---

## 4. Integração Híbrida com *Dice So Nice!*

Declarado em `relationships.recommends` no `module.json` (dependência opcional):
- **Um único `Roll` por tentativa** (proibido rolar duas vezes ou combinar `showForRoll` com `ChatMessage` contendo `rolls` sem suprimir um dos canais).
- `game.dice3d.showForRoll(roll, user, ...)` recebe o objeto `User` (não apenas ID) e respeita privacidade/whisper para dados ocultos de NPCs.
- **Sem bloqueio distribuído:** o commit no GM não espera a animação 3D dos clientes; cada cliente executa `Promise.race` com timeout (~6 s) e cai para o **d20 animado nativo (SVG/CSS)** se o DSN estiver inativo, desligado nas preferências do cliente ou em aba suspensa.
- Em **Modo Grupo**, animações 3D rodam em lote/compactadas para não enfileirar minutos de espera.

---

## 5. Integração com Tormenta20 (`1.6.6–1.6.7`)

- **Chaves reais verificadas:** resistências `fort`, `refl`, `vont`; perícias lidas de `CONFIG.T20.pericias` e `actor.system.pericias`; Ofícios resolvidos por entrada efetiva de cada ator (`label`/chave, pois `ofic` é ignorado em `prepareSkill`).
- **Somente Treinado:** `skill.st && !skill.treinado` (com override explícito do GM).
- **Atributo alternativo & modificadores:** respeita `prepareSkill(..., { atributo })` sem mutar a ficha, preservando `modificadores.pericias.atr[atributo]` e penalidade de armadura sem contagem dupla.
- **20 Natural / 1 Natural (RAW T20 JDA, p. 221):** padrão = sucesso/falha automáticos em testes em geral (setting do mundo permite alternar perícias para apenas destaque visual; resistências permanecem sempre automáticas). Em `2d20kh/kl`, `extractNatural` considera apenas o d20 **mantido**.
- **Publicação no Chat:** configurável (`native_and_summary`, `summary_only`, `native_only`), sempre a partir do **mesmo `Roll` já avaliado** (sem chamar `actor.rollPericia` como logger secundário, pois pode abrir diálogo ou consumir PM).
- **Poderes & PM (Fase 4/5):** débito atômico serializado no GM validando `pm.value + pm.temp >= cost` antes de acionar `spendMana()`, sem duplicar cobrança do sistema; mapeamento por `itemUuid` + heurística opcional (respeitando limite de Carisma em *Orgulho*, perícia escolhida em *Foco em Perícia* e exclusão de ataques em *Engenhosidade*).

---

## 6. Ferramentas do GM & Enricher de Diários

- **Painel Solicitador (`ApplicationV2`):** acionado via `getSceneControlButtons` (objeto de controles/tools na v14) e `game.keybindings.register` no `init`. Inclui seleção de `TokenDocument` UUID (suportando tokens não vinculados), prévia dos modificadores reais dos alvos, presets de CD (`10, 15, 20, 25, 30`), toggle `hiddenDc`, e controles ao vivo (*Pular AFK*, *Rolar pelo PJ*, *Cancelar*, *Fechar para todos*).
- **Enricher em Diários (`CONFIG.TextEditor.enrichers`):**
  ```text
  @Fatecast[pericia=perc cd=25 modo=popup alvos=todos titulo="Sentir a emboscada"]
  @Fatecast[resistencia=refl cd=22 modo=chat alvos=selecionados]
  ```
  - Enrichers com `cd` ou títulos sensíveis devem ficar apenas em páginas de Diário exclusivas do GM (ou omitir a CD secreta em páginas compartilhadas): o texto bruto de páginas compartilhadas chega ao cliente, e blocos `<section class="secret">` do Foundry só ocultam o HTML renderizado — não impedem um Observador de inspecionar o código-fonte da página.
  - O clique sempre abre o Solicitador pré-preenchido para confirmação segura do GM (sem disparo cego por `Shift+Clique`).

---

## 7. Protocolo de Rede & Estrutura de Arquivos

- **Autoridade:** `game.users.activeGM` gerencia uma fila serializada por `sessionId` (rejeitando comandos obsoletos ou duplicados). Clientes reidratam via `query("fatecast.getActiveSession")` no `ready` (sobrevivendo a F5).
- **Socket (`module.fatecast`):** broadcast de projeções visuais (`applyLocal()` explícito para o remetente).
- **Stack:** Vanilla `.mjs` + `.css` + `.hbs`, `Makefile`, `tools/check.mjs`, `tools/changelog.mjs`, `tools/package.sh`, `node --test tests/*.test.mjs`, `.github/skills/` (`commit`, `release`, `t20-rules`).

---

## 8. Roadmap Incremental (Gates Multi-Cliente por Fase)

Cada fase só fecha após validação com **1 GM + 2 jogadores** (testando ownership, `hiddenDc`, cliques duplos e F5):

- **Fase 0 — Scaffold, Regras Puras & Harness *(concluída)*:** bare+worktree, `module.json`, CI/CD, skills, `rules.mjs` endurecido e testes unitários (`node:test`).
- **Fase 1 — Protocolo Autoritativo + Adapter T20 + Modo Chat:** `CONFIG.queries`, fila de sessão, projeções de `hiddenDc`, adapter real do `tormenta20` 1.6.7, Solicitador GM (`ApplicationV2`) e Modo Chat para **Individual, Resistência e Grupo** (modificador inteiro limitado + Escolher 10).
- **Fase 2 — Popup BG3 + DSN Híbrido + Áudio & Temas:** `roll-popup.mjs` com `PARTS`, ponte DSN sem rolagem dupla (timeout + fallback d20 SVG/CSS), cadência de empilhamento de bônus, SFX CC0 e troca de tema.
- **Fase 3 — Teste com Ajuda (2 Fases) + Bônus em Dado:** fluxo sequencial Ajudantes (CD 10) → congelamento → Líder, além de dados de bônus restritos (`+1d4/+1d6/+1d8`, sem `d20`) e rerrolagem (*Sortudo* com aviso de PM).
- **Fase 4 — Teste Oposto + Teste Estendido + Enricher:** layout lado a lado com protocolo de desempate, `extended-tracker.mjs` baseado em log de eventos persistido e enricher `@Fatecast[...]` seguro.
- **Fase 5 — Poderes T20 & Débito Atômico de PM + Release:** detecção configurável (`itemUuid`), validação `pm.value + pm.temp`, testes em mesa real e release `v0.1.0`.
