# Fatecast — Blueprint & Especificação Técnica

> [!IMPORTANT]
> **Alvo Técnico:** Módulo independente (standalone) com **lock-in deliberado** em **Foundry VTT v14** (`14.370+`) e **Tormenta20** (`1.6.6+` / `1.6.7`), estruturado nos moldes de `lorekeeper` e `proscenium` (incluindo `AGENTS.md` e skills para desenvolvimento agêntico).

---

## 1. Visão Geral & Identidade

- **Nome:** **Fatecast**
- **ID do módulo:** `fatecast`
- **Propósito:** Dar ao Mestre de Tormenta20 uma ferramenta ágil e cinematográfica para solicitar testes de **Perícia**, **Atributo** e **Resistência** em modo **Chat** ou **Popup estilo Baldur's Gate 3**, respeitando integralmente as regras oficiais de **Tormenta20 — Jogo do Ano (JDA)**.
- **Princípios de Design:**
  1. **Zero atrito para o GM:** disparar um teste em menos de 5 segundos (ou 1 clique via Diário).
  2. **Fidelidade mecânica ao T20:** atributos alternativos, *Somente Treinado*, regra real de *Ajuda (CD 10)*, *Escolher 10*, *Teste Estendido (3 falhas)*, *Teste Oposto* e gasto de PM.
  3. **Espetáculo quando importa:** modo Popup sincronizado para toda a mesa, com animação em cadência BG3, áudio tátil e uso do dado 3D personalizado do jogador (*Dice So Nice!*) quando disponível.

---

## 2. Modos de Teste (Escopo v1)

| Modo | Regra T20 JDA | Comportamento no Fatecast |
|---|---|---|
| **Individual (1 PJ)** | `1d20 + Perícia/Atributo` vs CD | Foco centralizado estilo diálogo BG3. Suporta atributo alternativo (ex.: *Intimidação* com Força) e exibe aviso de *Somente Treinado*. |
| **Resistência (Atalho)** | *Fortitude*, *Reflexos*, *Vontade* | Atalho de 1 clique no painel do GM (individual ou grupo). Em T20, **20 natural = sucesso automático** e **1 natural = falha automática** sempre ativos para resistências. |
| **Grupo (Esforço Individual)** | N PJs rolam contra a mesma CD | Grid de retratos com rolagens simultâneas ao vivo. Critério configurável: *Individual* (cada um resolve o seu), *Maioria* ou *Todos devem passar*. |
| **Teste com Ajuda (2 Fases)** | Ajudantes rolam contra **CD 10**: sucesso dá `+1`, e cada `+10` acima dá `+1` extra (`20=+2`, `30=+3`…) | **Fase 1:** Ajudantes rolam (mesma perícia ou perícia de apoio definida pelo GM). **Fase 2:** os bônus conquistados encaixam visualmente nos slots do Líder antes de ele rolar. |
| **Teste Oposto** | Dois lados rolam (PJ vs NPC ou PJ vs PJ) | Dois d20 lado a lado no Popup. Desempate automático pela regra do T20: maior bônus total vence; persistindo o empate, solicita rerrolagem de desempate. |
| **Teste Estendido (Complexo)** | Atingir **X sucessos** antes de **3 falhas** | **Tracker persistente/minimizável** na tela (barra de Sucessos vs 3 Falhas). O GM dispara cada etapa escolhendo o PJ e a perícia da vez (permitindo variar perícias por rodada). |

---

## 3. Modos de Entrega & Experiência Visual (BG3)

### 3.1. Modo Chat *(Ritmo Rápido)*
- Envia um card compacto e estilizado no chat do Foundry com:
  - Título/contexto, perícia/atributo, CD (ou `CD ??` se oculta).
  - Lista de PJs alvo com botão **Rolar** clicável apenas pelo dono do ator (e pelo GM).
  - Atualização ao vivo de quem já rolou e resumo de sucessos/falhas.

### 3.2. Modo Popup BG3 *(Cinematográfico)*
- Abre um overlay centralizado sincronizado via socket para **toda a mesa** (os alvos interagem; os demais assistem como espectadores em tempo real).
- **Cadência em 4 tempos (o "juice"):**
  1. **Abertura:** som suave de pergaminho/tensão; exibe título, perícia, atributo-base e **CD** (ou `CD ??`).
  2. **Preparação (Slots inferiores):** o jogador vê o bônus base da ficha e pode ativar recursos antes de rolar (bônus da Ajuda já encaixados, modificador situacional, modo `2d20kh/kl`, poderes de PM ou *Escolher 10*).
  3. **Rolagem & Empilhamento:** o resultado natural do d20 pousa no centro; em seguida, cada badge de bônus salta em sequência para o centro com *ticks* sonoros crescentes enquanto o total sobe (`14` → `+14 Diplomacia` → `28` → `+2 Ajuda` → `30`).
  4. **Veredito:**
     - **Sucesso:** brilho dourado + acorde triunfante.
     - **Falha:** pulso carmesim + impacto grave (habilita botão de **Rerrolar** caso o PJ tenha *Sortudo* ou recurso compatível).
     - **CD Oculta:** exibe o total em tom neutro (*"Resultado registrado"*) para jogadores; apenas o GM vê o selo de Sucesso/Falha.

### 3.3. Temas Visuais
- **Tema padrão:** *Dark Fantasy / Pergaminho & Ouro* (inspiração direta em BG3 + atmosfera de Tormenta20).
- **Troca nas configurações:** suporte a CSS custom properties (`--fc-*`) com pelo menos um tema alternativo (*Foundry/T20 Nativo*, respeitando Light/Dark mode da v14).

### 3.4. Áudio
- Bundle leve de efeitos sonoros **CC0** (`.ogg` / `.webm`) embutidos no módulo:
  - `open` (abertura), `dice_roll` (fallback sem DSN), `bonus_tick` (empilhamento), `success`, `failure`, `nat20`, `nat1`.
- Configurações do módulo permitem substituir cada caminho de áudio por arquivos customizados da mesa.
- Toggle de **mute individual** por jogador (client setting).

---

## 4. Integração Híbrida com *Dice So Nice!*

Dependência **opcional** (`optional` em `module.json`):

```mermaid
flowchart LR
    A["Jogador clica em Rolar"] --> B{"Dice So Nice! ativo<br/>e habilitado pelo cliente?"}
    B -- Sim --> C["Esmaece d20 estático do Popup"]
    C --> D["Dispara Roll vinculada ao userId<br/>(usa o tema de dado 3D do PJ)"]
    D --> E["Aguarda término da animação 3D<br/>(game.dice3d.showForRoll)"]
    E --> F["Mostra resultado natural no centro"]
    B -- Não --> G["Anima d20 nativo (SVG/CSS)<br/>+ som de dados no Popup"]
    G --> F
    F --> H["Animação de empilhamento de bônus<br/>+ Veredito + Áudio"]
```

- Quando o DSN está ativo, o jogador sempre vê **o próprio dado 3D configurado** rolando na tela de todos.
- Sem DSN (ou com 3D desligado por performance), o fallback SVG/CSS garante 100% de funcionalidade sem quebrar o ritmo.

---

## 5. Integração Profunda com Tormenta20 (`1.6.6+`)

### 5.1. Leitura da Ficha
- Perícias completas do `actor.system.pericias` (incluindo perícias customizadas como *Ofício* específicos), atributos (`for`, `des`, `con`, `int`, `sab`, `car`), penalidade de armadura e flag de treinamento.
- Troca de atributo-base pelo GM recalcula automaticamente o modificador exibido antes da rolagem.

### 5.2. Recursos T20 no Popup (Pré e Pós-Rolagem)
- **Modificador situacional livre:** aceita número fixo (`+2`, `-5`) ou fórmula de dado (`+1d4`, `+1d6`).
- **Modo de rolagem:** Normal (`1d20`), Melhor de 2 (`2d20kh`), Pior de 2 (`2d20kl`) e **Escolher 10** (habilitável pelo GM ou disponível fora de pressão).
- **Poderes clássicos detectados automaticamente na ficha + PM livre:**
  - *Sortudo* (3 PM → rerrolar na mesma tela após ver o resultado, estilo *Inspiração* do BG3).
  - *Engenhosidade* (2 PM → soma Inteligência no teste de perícia).
  - *Orgulho* (1–5 PM → +2 por PM gasto).
  - *Foco em Perícia* (1 PM → rola 2d20 e fica com o melhor).
  - *Inspiração* / *Orientação* e **botão genérico "Gastar X PM"** (com campo de bônus/descrição livre para qualquer poder de classe, raça ou homebrew).
  - Dedução de PM executada diretamente em `actor.system.attributes.pm.value` com verificação de saldo e registro transparente no card.

### 5.3. Registro no Chat (Configurável)
Setting do mundo com 3 modos:
1. **`native_and_summary` (padrão):** gera a rolagem nativa do `tormenta20` (preservando histórico e hooks de outros módulos) + card resumo consolidado do Fatecast.
2. **`summary_only`:** apenas o card consolidado do Fatecast (chat mais limpo).
3. **`native_only`:** apenas as mensagens nativas do T20.

### 5.4. Regra de 20 Natural / 1 Natural
- **Resistências:** sempre sucesso/falha automática (regra oficial T20).
- **Perícias e Atributos:** setting configurável entre *Apenas destaque visual/sonoro* (RAW T20) ou *Sucesso/Falha automática* (regra da casa comum).

---

## 6. Ferramentas do GM & Enricher de Diários

### 6.1. Painel Solicitador (`ApplicationV2`)
- Acessível por botão na barra lateral de controles (Token/Chat) e atalho de teclado configurável.
- **Alvos rápidos:** *Todos os PJs conectados*, *Tokens selecionados*, *Seleção manual*, ou *Líder + Ajudantes* / *Lado A vs Lado B*.
- **Prévia de modificadores:** mostra o bônus atual de cada PJ selecionado na perícia escolhida para o GM calibrar a CD na hora.
- **Presets de CD T20:** `10` (Fácil), `15` (Média), `20` (Difícil), `25` (Muito Difícil), `30` (Quase Impossível) + input livre + **CD Oculta**.
- **Controle de sessão ao vivo:** durante um Popup ativo, o GM tem controles para **Pular PJ ausente/AFK**, **Rolar pelo PJ**, **Cancelar** ou **Fechar para todos**.

### 6.2. Enricher em Diários (`JournalEntryPage`)
Permite embutir chamadas clicáveis diretamente nas cenas da campanha:
```text
@Fatecast[pericia=percepcao cd=25 modo=popup alvos=todos titulo="Sentir a emboscada"]
@Fatecast[resistencia=ref cd=22 modo=chat alvos=selecionados]
@Fatecast[pericia=diplomacia atributo=for cd=20 modo=popup ajuda=true titulo="Intimidar o capitão"]
@Fatecast[estendido=true sucessos=4 cd=20 titulo="Atravessar a tempestade de areia"]
```
- Visível como botão estilizado apenas para o GM; 1 clique abre o Solicitador pré-preenchido (ou dispara direto com `Shift+Clique`).

---

## 7. Arquitetura Técnica (Foundry v14)

### 7.1. Stack & Convenções
- **UI:** `foundry.applications.api.HandlebarsApplicationMixin(foundry.applications.api.ApplicationV2)` (zero dependências legadas de `Application` v1 ou jQuery).
- **Sincronização de Rede:**
  - `CONFIG.queries` (Foundry v13/v14) para comandos cliente → GM (ex.: submeter rolagem, gastar PM, solicitar rerrolagem) com o **GM como fonte da verdade** do estado da sessão de teste.
  - `game.socket.emit("module.fatecast", ...)` para broadcast de estado e eventos visuais (abrir popup, avançar fase de Ajuda, disparar animação de bônus, fechar popup).
- **Persistência do Teste Estendido:** salvo em flag de mundo (`world` setting ou flag em `game.settings`) para sobreviver a F5/recarregamentos durante a sessão.

### 7.2. Estrutura de Repositório Sugerida *(molde `lorekeeper` / `proscenium`)*
```text
fatecast/
├── AGENTS.md
├── .agents/
│   └── skills/               # Skills de desenvolvimento agêntico (commit, foundry-v14, t20-rules, release)
├── module.json
├── package.json              # Scripts de lint, testes unitários (vitest) e empacotamento
├── lang/
│   ├── pt-BR.json
│   └── en.json
├── scripts/
│   ├── fatecast.mjs          # Entrypoint, hooks (init, ready, renderSceneControls)
│   ├── settings.mjs          # Configurações do mundo e do cliente
│   ├── socket.mjs            # Queries + broadcast de estado
│   ├── t20/
│   │   ├── adapter.mjs       # Leitura de perícias, atributos, resistências e rolagens T20
│   │   ├── powers.mjs        # Detecção de poderes clássicos + dedução de PM
│   │   └── rules.mjs         # Cálculo de Ajuda (CD 10), Oposto, Estendido, Nat20/Nat1
│   ├── apps/
│   │   ├── requester.mjs     # Painel do GM (ApplicationV2)
│   │   ├── roll-popup.mjs    # Overlay cinematográfico BG3 (ApplicationV2)
│   │   └── extended-tracker.mjs # Tracker minimizável de Teste Estendido
│   ├── dice/
│   │   ├── dsn-bridge.mjs    # Integração opcional com Dice So Nice!
│   │   └── native-d20.mjs    # Fallback animado SVG/CSS
│   ├── audio.mjs             # Gerenciador de SFX + overrides + mute
│   ├── chat.mjs              # Cards do modo Chat e resumo consolidado
│   └── enricher.mjs          # Parser de @Fatecast[...] em Diários
├── templates/                # Templates Handlebars (.hbs)
├── styles/                   # CSS modular + temas (dark-fantasy.css, native.css)
├── assets/
│   └── sfx/                  # Efeitos sonoros CC0 (.ogg/.webm)
└── tests/                    # Testes unitários das regras puras (rules.mjs, enricher.mjs, powers.mjs)
```

---

## 8. Roadmap de Implementação

- **Fase 0 — Scaffold & Harness Agêntico:** criar repo `fatecast` no molde de `lorekeeper` / `proscenium`, `AGENTS.md`, skills, `module.json` (v14 + T20 1.6.6+), setup de testes unitários e symlink local no Foundry.
- **Fase 1 — Motor T20 + Modo Chat:** `adapter.mjs`, `rules.mjs`, Painel do GM (`requester.mjs`) e solicitações de Individual, Grupo e Resistência no Chat.
- **Fase 2 — Popup BG3 + DSN + Áudio:** `roll-popup.mjs`, protocolo socket/queries, ponte híbrida do *Dice So Nice!* + fallback d20 nativo, cadência de empilhamento de bônus, temas e SFX CC0.
- **Fase 3 — Ajuda (2 Fases) + Poderes/PM:** fluxo sequencial Ajudantes → Líder, detecção de poderes T20 + gasto de PM e rerrolagem (*Sortudo*) na mesma tela.
- **Fase 4 — Teste Oposto + Teste Estendido + Enricher:** layout lado a lado de Oposto, `extended-tracker.mjs` persistente e `@Fatecast[...]` em Diários.
- **Fase 5 — Polimento & Release:** testes em mesa real (GM + múltiplos clientes), documentação e workflow de release no GitHub.
