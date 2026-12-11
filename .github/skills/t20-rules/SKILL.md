---
name: t20-rules
description: Referência autoritativa das regras de Tormenta20 (Jogo do Ano) e da estrutura de dados verificada do sistema tormenta20 (1.6.6–1.6.7) no Foundry VTT v14 usadas pelo módulo Fatecast. Consulte sempre que implementar ou alterar mecânicas de testes, ajuda, opostos, estendidos, resistências ou poderes de PM.
---

# Skill: Regras de Tormenta20 (JDA) & Dados do `tormenta20` 1.6.x

Toda lógica mecânica pura do Fatecast vive em `scripts/t20/rules.mjs` e deve ter testes correspondentes em `tests/rules.test.mjs`.

## 1. Chaves & Campos Verificados no `tormenta20` (`1.6.6–1.6.7`)

- **Resistências (`CONFIG.T20.pericias`):** **`fort`** (Fortitude), **`refl`** (Reflexos — **não** `ref`), **`vont`** (Vontade).
- **Atributos (`actor.system.atributos`):** `for`, `des`, `con`, `int`, `sab`, `car`.
- **Somente Treinado vs Treinado (`CreatureData.schemaSkill`):**
  - `skill.st` (`boolean`): indica que a perícia exige treinamento (*Somente Treinado*).
  - `skill.treinado` (`boolean`): indica que o ator é treinado naquela perícia.
  - A checagem correta de bloqueio é **`skill.st && !skill.treinado`** (com override explícito do GM).
- **Troca de atributo-base:** `prepareSkill()` aplica também `modificadores.pericias.atr[atributo]` e penalidade de armadura. Não faça subtração/soma ingênua de atributos: use ou espelhe `prepareSkill(..., { atributo })` sem mutar a ficha.
- **Ofícios:** a chave `ofic` é ignorada por `prepareSkill()`. Ofícios concretos usam chaves próprias (ex.: `alqu`, `arme`) ou entradas customizadas com `label`. Resolva por entrada efetiva de cada ator.
- **Rolagens nativas:** `actor.rollPericia` / `actor.rollAtributo` podem abrir diálogos ou gastar PM mesmo com `{ message: false }`. Nunca os chame como "logger secundário" após já ter rolado.

## 2. Testes, CD e 20/1 Natural (T20 JDA, Cap. 5 — p. 221)

- **Sucesso/Falha Automáticos (RAW JDA):** em testes em geral, **20 natural** é sempre sucesso automático e **1 natural** é sempre falha automática (setting padrão `auto_success_failure`). O GM pode mudar perícias/atributos para `highlight_only` (regra da casa); resistências permanecem sempre automáticas.
- **Teste Aberto (`dc == null`):** não há veredito (`{ success: null, margin: null }`).
- **Dado mantido (`extractNatural`):** em `2d20kh` / `2d20kl`, o natural é o **d20 mantido** (ignorando dados descartados e dados bônus como `1d4`).
- **Escolher 10:** substitui o d20 por `10` fixo e suprime 20/1 natural (`take10: true`).

## 3. Regra Oficial de Ajuda (T20 JDA)

- Cada ajudante testa contra **CD 10**:
  - `total < 10` → `+0`
  - `10–19` → `+1`, `20–29` → `+2`, `30–39` → `+3` (`1 + Math.floor((total - 10) / 10)`).
- Com RAW 20/1 natural ativo (e não `take10`): `natural === 1` resulta em `+0`; `natural === 20` garante mínimo `+1`.
- No Popup, o fluxo é em **2 fases**: todos os ajudantes finalizam (ou são pulados) e o bônus congela antes do Líder rolar.

## 4. Teste Oposto, Estendido & Grupo

- **Oposto:** maior total vence. Desempate T20: maior **bônus estático** (`modifier`). Empate técnico invalida ambas as tentativas e abre nova rodada de desempate.
- **Estendido:** modelado como **log ordenado de eventos** (`[{ success }]`), congelando no primeiro limiar atingido (`targetSuccesses` ou `maxFailures = 3`).
- **Grupo (`evaluateGroupCheck`):** pulados/AFK são excluídos do denominador; `majority` exige maioria estrita (`passed > totalEligible / 2`); `all` nunca retorna sucesso se `totalEligible === 0`.

## 5. Poderes & PM (Fase 5)

- O saldo real de PM é **`actor.system.attributes.pm.value + actor.system.attributes.pm.temp`**.
- `ActorT20.spendMana()` consome `pm.temp` primeiro, mas limita em `0` sem rejeitar saldo insuficiente: valide saldo integral antes de debitar, de forma serializada no GM, e nunca cobre pelo Fatecast e pelo sistema na mesma ação.
- *Sortudo* (3 PM, 1x por teste, novo resultado vale mesmo pior), *Orgulho* (limite pelo Carisma, não fixo 1–5), *Foco em Perícia* (apenas na perícia escolhida), *Engenhosidade* (2 PM, exclui ataques). Preferir mapeamento por `itemUuid` em vez de heurística pura por nome.
