# Diretrizes para Agentes de IA (`AGENTS.md`) — Fatecast

Este documento orienta qualquer agente de IA (Gemini, Claude, Copilot, Cursor, etc.) a desenvolver, corrigir bugs e publicar releases no módulo **Fatecast** para **Foundry VTT v14+** e **Tormenta20 (`1.6.6+`)**.

---

## 1. Visão & Integridade Conceitual

- **Projeto:** **Fatecast** (`id: "fatecast"`, repositório `DMBerlin/foundryvtt-module--fatecast`).
- **O que é:** Uma ferramenta para o Mestre de **Tormenta20 (Foundry VTT v14+)** solicitar testes de **Perícia**, **Atributo** e **Resistência** (Individual, Grupo, Ajuda em 2 Fases, Oposto e Estendido) em modo **Chat** ou **Popup cinematográfico estilo Baldur's Gate 3**, com integração opcional ao **Dice So Nice!** (usando o dado 3D configurado de cada jogador), efeitos sonoros CC0, temas configuráveis e suporte a poderes/PM da ficha T20.
- **Lock-in deliberado:** O módulo mira exclusivamente **Foundry VTT v14+** e **Tormenta20 (`1.6.6+`)**. Não introduza camadas genéricas para outros sistemas.
- **Stack:** **Vanilla ES Modules (`.mjs`) + CSS puro + Handlebars (`.hbs`)** — zero bundler, zero dependências `npm` de runtime. Testes unitários com `node:test`.
- **Blueprint canônico:** [`docs/BLUEPRINT.md`](docs/BLUEPRINT.md).

---

## 2. Arquitetura Técnica (Foundry VTT v14+ & Tormenta20 1.6.x)

- **UI:** todas as janelas usam `HandlebarsApplicationMixin(ApplicationV2)` (zero `Application` v1, zero jQuery).
- **Rede & Autoridade:**
  - `CONFIG.queries` (Foundry v14) para ações cliente → GM (submeter rolagem, gastar PM, solicitar rerrolagem), mantendo o **GM como fonte da verdade** da sessão de teste.
  - `game.socket` (`module.fatecast`) para broadcast de estado e gatilhos visuais sincronizados (abrir popup, avançar fase de Ajuda, empilhamento de bônus, fechar popup).
- **Dado 3D Híbrido (`scripts/dice/`):**
  - Se `dice-so-nice` estiver ativo e habilitado no cliente, dispara a rolagem vinculada ao `userId` do jogador (preservando seu tema 3D) e aguarda o fim da animação antes do empilhamento de bônus.
  - Caso contrário, executa animação nativa de d20 em SVG/CSS dentro do Popup.
- **Regras Puras (`scripts/t20/rules.mjs`):** toda matemática de Tormenta20 (Ajuda CD 10, Nat20/Nat1, desempate de Teste Oposto, progresso de Teste Estendido) vive em funções puras sem dependência de globals do Foundry, 100% cobertas por `tests/rules.test.mjs`.
- **Temas (`styles/fatecast.css`):** tokens CSS `--fc-*` com tema padrão *Dark Fantasy / Pergaminho & Ouro* e alternativa *Nativo Foundry/T20*.
- **Localização (`lang/pt-BR.json` e `lang/en.json`):** paridade estrita de chaves `FATECAST.*`, validada automaticamente por `make check`.

---

## 3. Mapa de Arquivos

```text
├── module.json                  # Manifesto Foundry v14+ (Tormenta20 1.6.6+, socket: true)
├── CHANGELOG.md                 # Keep a Changelog + SemVer (gerenciado por tools/changelog.mjs)
├── Makefile                     # Validação, testes, package, bundle, symlink e deploy local
├── LICENSE                      # MIT
├── README.md                    # Documentação e instalação via manifesto público
├── AGENTS.md                    # Este guia operacional
├── docs/BLUEPRINT.md            # Especificação técnica e roadmap do Fatecast
├── .github/
│   ├── workflows/               # CI (push/PR) e Release (tag vX.Y.Z -> GitHub Release)
│   └── skills/                  # Skills do repositório (commit, release, t20-rules)
├── tools/
│   ├── changelog.mjs            # CLI para Unreleased, SemVer, release e notas
│   ├── check.mjs                # Validação estática (manifesto, arquivos, chaves i18n, templates)
│   └── package.sh               # Empacota dist/module.zip e dist/module.json para Release
├── lang/
│   ├── pt-BR.json               # Traduções PT-BR (referência)
│   └── en.json                  # Traduções EN
├── scripts/
│   ├── constants.mjs            # MODULE_ID, SETTINGS, modos, presets de CD e poderes T20
│   ├── settings.mjs             # Registro de settings do mundo e do cliente
│   ├── fatecast.mjs             # Entrypoint, hooks Foundry v14 e API pública
│   ├── t20/                     # Regras puras (rules.mjs), adapter da ficha e poderes/PM
│   ├── apps/                    # ApplicationV2: Solicitador GM, Popup BG3, Tracker Estendido
│   └── dice/                    # Ponte Dice So Nice! + fallback d20 nativo
├── templates/                   # Templates Handlebars (.hbs)
├── styles/fatecast.css          # Estilos e temas (--fc-*)
├── assets/sfx/                  # Efeitos sonoros CC0 (.ogg/.webm)
└── tests/                       # Testes unitários (`node --test tests/*.test.mjs`)
```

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
   - Referência autoritativa das regras de **Tormenta20 — Jogo do Ano** aplicadas pelo Fatecast (Ajuda CD 10, Nat20/Nat1, Testes Opostos, Testes Estendidos, Escolher 10 e poderes clássicos de PM).
