# Changelog

Todas as mudanças notáveis neste projeto serão documentadas neste arquivo.

O formato segue [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/), e este projeto adota [Versionamento Semântico](https://semver.org/lang/pt-BR/).

## [Unreleased]

### Added
- Estrutura inicial do módulo Fatecast para Foundry VTT v14 e Tormenta20 (`1.6.6–1.6.7`).
- Especificação técnica em `docs/BLUEPRINT.md` alinhada após review adversário multi-modelo.
- Motor de regras puras de Tormenta20 (`scripts/t20/rules.mjs`) com extração de natural (`extractNatural`), avaliação de Grupo (`evaluateGroupCheck`), projeção segura de CD oculta (`projectSessionForAudience`) e testes unitários (`tests/rules.test.mjs`).
- Ferramentas de validação (`tools/check.mjs`), changelog (`tools/changelog.mjs`), empacotamento (`tools/package.sh`), CI/CD e skills de desenvolvimento agêntico (`commit`, `release`, `t20-rules`).
- No Popup BG3, o d20 3D do Dice So Nice! rola na arena do herói (`[data-fc-dsn-stage]`), acima da janela; os limites são atualizados ao arrastar o popup. Se a arena não puder ser usada (popup minimizado, fora da tela, pequeno demais ou falha ao confinar), o d20 nativo é usado no lugar do dado 3D. A área de jogo e o `z-index` originais do DSN são restaurados ao fim da rolagem e ao minimizar, fechar ou re-renderizar a arena.
- Teste Individual aceita vários PJs: no modo Popup, cada jogador alvo recebe seu próprio Popup cinematográfico focado nos próprios PJs (progresso e dado 3D restritos a eles), enquanto o Mestre e os espectadores acompanham todos os resultados pelo card de Chat.
- O card de Chat agora é publicado e atualizado ao vivo também nas sessões entregues por Popup, servindo de painel de acompanhamento (Rolar pelo PJ, Pular, Cancelar) sem expor a CD oculta.
- Com CD oculta, o Mestre vê no próprio card de Chat a CD real, o veredito e a margem de cada PJ (apenas no DOM local do Mestre; mensagem e flags públicas continuam sem segredos). Cards concluídos ganham o botão "Encerrar teste" para o Mestre fechar os Popups pessoais.

### Fixed
- Chave de Reflexos corrigida de `ref` para `refl` (conforme `tormenta20` 1.6.6/1.6.7).
- Regra padrão de 20/1 natural alinhada ao RAW de Tormenta20 JDA (p. 221) e tratamento seguro de testes sem CD (`dc == null`).
- Progresso de Teste Estendido refatorado para log ordenado de eventos com congelamento no primeiro limiar terminal.
