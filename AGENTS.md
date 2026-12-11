# Diretrizes para Agentes de IA (`AGENTS.md`) — Fatecast

Este documento orienta qualquer agente de IA (Gemini, Claude, Copilot, Cursor, etc.) a desenvolver, corrigir bugs e publicar releases no módulo **Fatecast** para **Foundry VTT v14** (`14.370`) e **Tormenta20** (`1.6.6–1.6.7`).

---

## 1. Visão & Integridade Conceitual

- **Projeto:** **Fatecast** (`id: "fatecast"`, repositório `DMBerlin/foundryvtt-module--fatecast`).
- **O que é:** Solicitador de testes para **Tormenta20 (Foundry VTT v14)** em modo **Chat** ou **Popup cinematográfico estilo Baldur's Gate 3** (Individual, Resistência, Grupo, Ajuda em 2 Fases, Oposto e Estendido), com integração opcional ao **Dice So Nice!**, SFX CC0 e temas configuráveis.
- **Lock-in deliberado:** Mira exclusivamente **Foundry VTT v14** e **Tormenta20 (`1.6.6–1.6.7`)**. Não introduza camadas genéricas para outros sistemas.
- **Stack:** **Vanilla ES Modules (`.mjs`) + CSS puro + Handlebars (`.hbs`)** — zero bundler, zero dependências `npm` de runtime. Testes unitários via `node:test`.
- **Blueprint canônico:** [`docs/BLUEPRINT.md`](docs/BLUEPRINT.md).

---

## 2. Contratos Arquiteturais Obrigatórios (Foundry v14 & T20 1.6.x)

- **UI (`ApplicationV2`):** todas as janelas usam `HandlebarsApplicationMixin(ApplicationV2)` com `PARTS` para updates granulares (sem resetar animações CSS nem inputs). Hooks v14: `getSceneControlButtons` (objeto de controles/tools) e `renderChatMessageHTML` (`HTMLElement`, zero jQuery).
- **Autoridade & Confidencialidade:**
  - Clientes enviam apenas *intenção* via `CONFIG.queries` (`User#query`); o GM (`game.users.activeGM`) serializa comandos por `sessionId`, valida remetente/ownership (incluindo `TokenDocument` sintético) e avalia **um único `Roll`** por tentativa.
  - **Projeção obrigatória (`projectSessionForAudience`):** quando `hiddenDc` estiver ativo, `dc`, `margin`, `success`, `autoOutcome` e `groupSummary` **nunca** podem ser enviados a jogadores (nem salvos em `world` settings ou flags públicas de chat).
  - `game.socket` (`module.fatecast`) é canal apenas de notificação visual (sempre com `applyLocal()` no remetente).
- **Dado 3D Híbrido (DSN):** um único `Roll` por tentativa (sem rolagem/animação dupla). `showForRoll(roll, user)` recebe objeto `User`, roda com `Promise.race` + timeout (~6 s) e nunca bloqueia o estado autoritativo no GM.
- **Regras Puras (`scripts/t20/rules.mjs`):** matemática pura de T20 JDA (`fort`/`refl`/`vont`, RAW 20/1 natural, `dc == null`, `extractNatural`, Ajuda CD 10, Oposto, Estendido por log de eventos, Grupo e projeção de `hiddenDc`), coberta por `tests/rules.test.mjs`.

---

## 3. Estado Atual vs Planejado

- **Implementado hoje (Fase 0):** manifesto `module.json`, settings (`scripts/settings.mjs`), constantes (`scripts/constants.mjs`), entrypoint (`scripts/fatecast.mjs`), motor de regras puras (`scripts/t20/rules.mjs`), temas base (`styles/fatecast.css`), i18n `pt-BR`/`en`, testes unitários (`tests/rules.test.mjs`), CI/CD e skills.
- **Planejado (Fases 1–5):** ver roadmap incremental em [`docs/BLUEPRINT.md`](docs/BLUEPRINT.md).

---

## 4. Fluxo de Desenvolvimento, Foundry Local & Validação

Este repositório usa **Git `bare` + `worktrees`** (`.bare/` + `.git` + worktrees irmãos como `main/`, `feat-*/`).

- `make check` — roda `tools/check.mjs`, `node --check` em todos os `.mjs` e `node --test tests/*.test.mjs`. **Obrigatório passar com 0 erros antes de qualquer commit.**
- `make package` — gera e valida `dist/module.zip` e `dist/module.json` para GitHub Release.
- `make link` — cria symlink do worktree atual direto em `~/Library/Application Support/FoundryVTT/Data/modules/fatecast` para reload instantâneo com `F5`.
- `make deploy` — gera bundle limpo em `dist/fatecast/` + `dist/fatecast.zip` e aponta o symlink do Foundry local para o bundle.

---

## 5. Skills do Repositório (`.github/skills/`)

Todo agente deve consultar e respeitar as skills registradas em `.github/skills/<nome>/SKILL.md`:

1. **`commit`** ([`.github/skills/commit/SKILL.md`](.github/skills/commit/SKILL.md)):
   - Commits atômicos, padrão *Conventional Commits*, mensagem em **linha única** e **estritamente sem `--trailer`**.
2. **`release`** ([`.github/skills/release/SKILL.md`](.github/skills/release/SKILL.md)):
   - Corta versão SemVer em `CHANGELOG.md` e `module.json` (`tools/changelog.mjs`), valida com `make package` e `make check`, cria tag assinada `vX.Y.Z`, faz `git push --atomic origin main vX.Y.Z` e acompanha `.github/workflows/release.yml` até `releases/latest/download/module.json` servir a nova versão.
3. **`t20-rules`** ([`.github/skills/t20-rules/SKILL.md`](.github/skills/t20-rules/SKILL.md)):
   - Referência das regras de **Tormenta20 — Jogo do Ano** e dos campos reais do sistema `tormenta20` (`1.6.6–1.6.7`).
