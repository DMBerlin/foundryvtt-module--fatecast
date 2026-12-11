---
name: commit
description: Instrui o agente a realizar commits atômicos e semânticos (Conventional Commits) em linha única e estritamente sem trailers (--trailer). Use sempre que for commitar alterações neste repositório.
---

# Skill: Commit Atômico & Semântico

Sempre que for realizar um commit neste repositório, siga rigorosamente todas as regras abaixo.

## Regras Obrigatórias

1. **Commits Atômicos:**
   - Cada commit deve representar **uma única responsabilidade lógica** (ex.: uma correção, uma feature, uma refatoração ou atualização de documentação).
   - Se houver alterações de naturezas distintas no workspace, faça `git add` seletivo e crie commits separados.
2. **Conventional Commits:**
   - Utilize prefixos semânticos claros: `feat:`, `fix:`, `style:`, `refactor:`, `docs:`, `build:`, `test:`, `chore:`.
   - Escopo opcional entre parênteses quando agregue clareza (ex.: `fix(ui): ...`).
3. **Mensagem em Linha Única:**
   - A mensagem de commit deve conter **apenas o cabeçalho em uma única linha** (idealmente até 72–100 caracteres).
   - **Proibido** adicionar corpo multi-linha, quebras de linha ou listas na mensagem do commit.
4. **Estritamente Sem Trailers:**
   - **Nunca** utilize a flag `--trailer` nem adicione linhas de metadados como `Co-authored-by:`, `Signed-off-by:`, `Reviewed-by:` ou equivalentes.

## Validação Antes do Commit

Antes de commitar alterações de código, templates ou traduções:
1. Execute `make check` e garanta que todas as validações (manifesto, arquivos declarados, chaves i18n, templates e sintaxe JS) passem com `0` erros.
2. Revise `git status -sb` e `git diff --staged --stat` para confirmar a atomicidade do commit.

## Exemplos

**Correto:**
```bash
git commit -m "feat: add prepared spells filter to Grimoire tab"
git commit -m "fix: prevent stacked column overlap below 960px"
git commit -m "chore(release): v0.1.0"
```

**Incorreto (proibido):**
- Mensagem com múltiplas linhas ou parágrafo de descrição.
- Uso de `--trailer` ou assinatura `Co-authored-by: ...`.
- Misturar feature nova + correção de bug + formatação genérica no mesmo commit.
