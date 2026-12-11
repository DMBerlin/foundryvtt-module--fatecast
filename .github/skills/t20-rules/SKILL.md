---
name: t20-rules
description: Referência autoritativa das regras de Tormenta20 (Jogo do Ano) e da estrutura de dados do sistema tormenta20 (1.6.6+) no Foundry VTT v14 usadas pelo módulo Fatecast. Consulte sempre que implementar ou alterar mecânicas de testes, ajuda, opostos, estendidos, resistências ou poderes de PM.
---

# Skill: Regras de Tormenta20 (JDA) no Fatecast

Toda lógica mecânica do Fatecast deve respeitar rigorosamente o **Tormenta20 — Jogo do Ano (JDA)** e manter cálculos puros em `scripts/t20/rules.mjs` com cobertura em `tests/rules.test.mjs`.

## 1. Testes de Perícia, Atributo e Resistência

- **Fórmula base:** `1d20 + modificador` contra uma **CD** (`total >= dc` é sucesso).
- **Resistências (`fort`, `ref`, `vont`):** são perícias no sistema `tormenta20`, mas possuem regra própria de crítico:
  - **20 natural:** sempre **sucesso automático** (independente da CD).
  - **1 natural:** sempre **falha automática** (independente da CD).
- **Perícias comuns e Atributos:**
  - RAW (padrão): 20 natural e 1 natural **não** são sucesso/falha automática — apenas destaque visual/sonoro.
  - Opcional via setting do mundo (`nat20Rule`): o GM pode ativar sucesso/falha automática também para perícias/atributos.
- **Somente Treinado:** perícias marcadas como treinadas (`treinado` na ficha) exigem treinamento; o Fatecast sinaliza claramente na UI quando o PJ não é treinado, mas permite override do GM.
- **Atributo Alternativo:** o GM pode substituir o atributo-base (ex.: *Intimidação* com `for` em vez de `car`), recalculando `bonus_final = bonus_atual - attr_padrao + attr_alternativo`.

## 2. Regra Oficial de Ajuda (T20 JDA)

- Cada ajudante realiza um teste (da mesma perícia ou perícia de apoio aprovada pelo GM) contra **CD 10**.
- **Falha (`total < 10`):** concede `+0`.
- **Sucesso (`total >= 10`):** concede **`+1`**, mais **`+1` adicional para cada 10 pontos completos acima de 10**:
  - `10–19` → `+1`
  - `20–29` → `+2`
  - `30–39` → `+3`
  - Fórmula exata: `total < 10 ? 0 : 1 + Math.floor((total - 10) / 10)`.
- No Fatecast, o fluxo no Popup é em **2 fases sequenciais**: Ajudantes rolam primeiro → bônus encaixam nos slots do Líder → Líder rola com a soma aplicada.

## 3. Teste Oposto

- Dois lados rolam (PJ vs NPC ou PJ vs PJ). Maior total vence.
- **Desempate oficial T20:** vence quem tiver o **maior bônus total** (sem contar o d20). Se os bônus também forem iguais, ocorre **empate técnico** e ambos devem rerrolar.

## 4. Teste Estendido (Complexo)

- O grupo precisa acumular **`targetSuccesses`** sucessos (tipicamente 3, 5 ou 7) antes de acumular **`maxFailures`** falhas (padrão oficial T20: **3 falhas**).
- Cada rodada pode envolver PJs e perícias diferentes; por isso o Fatecast usa um **tracker persistente/minimizável**.

## 5. Escolher 10 & Poderes Clássicos de PM

- **Escolher 10:** substitui o d20 pelo valor fixo `10` (sem rolagem, sem 20/1 natural).
- **Poderes detectados automaticamente pelo nome normalizado na ficha (`actor.items`):**
  - *Sortudo* — `3 PM`, rerrolar o teste após ver o resultado.
  - *Engenhosidade* — `2 PM`, soma modificador de Inteligência (`system.atributos.int.value`) em teste de perícia.
  - *Orgulho* — `1–5 PM`, `+2` por PM gasto.
  - *Foco em Perícia* — `1 PM`, rola `2d20kh` (melhor de 2).
- **Gasto de PM livre:** sempre disponível para cobrir qualquer outro poder, magia ou homebrew.
- **Caminho na ficha `tormenta20`:** `actor.system.attributes.pm.value` (verificar saldo antes de deduzir; nunca deixar negativo).
