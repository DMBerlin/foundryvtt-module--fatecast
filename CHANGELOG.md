# Changelog

Todas as mudanças notáveis neste projeto serão documentadas neste arquivo.

O formato segue [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/), e este projeto adota [Versionamento Semântico](https://semver.org/lang/pt-BR/).

## Unreleased

## v0.1.0 - 2026-12-11

**Compatibilidade:** Foundry VTT (mínimo 14, verificado 14.370) · Tormenta20 (mínimo 1.6.6, verificado 1.6.7)

### Added
- Estrutura inicial do módulo Fatecast para Foundry VTT v14 e Tormenta20 (`1.6.6–1.6.7`).
- Especificação técnica em `docs/BLUEPRINT.md` alinhada após review adversário multi-modelo.
- Motor de regras puras de Tormenta20 (`scripts/t20/rules.mjs`) com extração de natural (`extractNatural`), avaliação de Grupo (`evaluateGroupCheck`), projeção segura de CD oculta (`projectSessionForAudience`) e testes unitários (`tests/rules.test.mjs`).
- Ferramentas de validação (`tools/check.mjs`), changelog (`tools/changelog.mjs`), empacotamento (`tools/package.sh`), CI/CD e skills de desenvolvimento agêntico (`commit`, `release`, `t20-rules`).
- No Popup BG3, o d20 3D do Dice So Nice! rola na arena do herói (`[data-fc-dsn-stage]`), acima da janela; os limites são atualizados ao arrastar o popup. Se a arena não puder ser usada (popup minimizado, fora da tela, pequeno demais ou falha ao confinar), o d20 nativo é usado no lugar do dado 3D. A área de jogo e o `z-index` originais do DSN são restaurados ao fim da rolagem e ao minimizar, fechar ou re-renderizar a arena.
- Teste Individual aceita vários PJs: no modo Popup, cada jogador alvo recebe seu próprio Popup cinematográfico focado nos próprios PJs (progresso e dado 3D restritos a eles), enquanto o Mestre e os espectadores acompanham todos os resultados pelo card de Chat.
- O card de Chat agora é publicado e atualizado ao vivo também nas sessões entregues por Popup, servindo de painel de acompanhamento (Rolar pelo PJ, Pular, Cancelar) sem expor a CD oculta.
- Testes Opostos no Solicitador (Lado A × Lado B, sem CD), no Popup e no card de Chat: selo VS, contador de rodada, destaque do vencedor e aviso de empate técnico com os botões do Mestre "Próxima Rodada" e decisão manual do empate.
- Testes Estendidos no Solicitador (sucessos necessários e falhas permitidas) com painel persistente: as etapas são registradas automaticamente (uma vez por sessão e PJ), sobrevivem ao F5 do Mestre e respeitam a CD oculta para os jogadores.
- Enriquecedor de diário `@Fatecast[...]` abre o Solicitador pré-preenchido (inclusive `alvos=todos|selecionados`).
- Com CD oculta, o Mestre vê no próprio card de Chat a CD real, o veredito e a margem de cada PJ (apenas no DOM local do Mestre; mensagem e flags públicas continuam sem segredos). Cards concluídos ganham o botão "Encerrar teste" para o Mestre fechar os Popups pessoais.

### Fixed
- O card de Chat não revela mais o total nem o SUCESSO/FALHA antes de o d20 (3D ou do Popup) terminar de rolar: cada cliente mascara localmente as linhas ainda em animação com um selo "Rolando…" (e o resumo da sessão enquanto houver dado rolando), revelando-as com um fade quando o dado assenta; um tempo-limite de segurança garante que nenhuma linha fique oculta. O card que chega antes da sessão atualizada (inclusive de uma sessão que o cliente ainda não recebeu) é mascarado por um instante (nunca o histórico do Chat ao recarregar), e um resultado já exposto por essa máscara expirada nunca é animado depois; rolagens em fila (inclusive na fila e na montagem do palco do Popup) só começam a contar o tempo-limite quando o dado realmente começa a rolar, rolagens obsoletas (nova rodada oposta, nova tentativa, cancelamento, encerramento) são descartadas sem interromper a rolagem mais nova nem cair no dado 3D avulso, e o bônus de Ajuda acumulado do líder, o selo "Travada" e os controles de desempate/encerramento do Mestre (no Chat e no Popup) esperam o dado assentar. Um teste cancelado fecha o Popup pessoal na hora, sem esperar a animação.
- Etapas vinculadas a um Teste Estendido com CD oculta sempre herdam a CD oculta (no Mestre e no Solicitador, onde a opção fica travada até desvincular); vínculos a testes encerrados ou inexistentes são recusados, e abrir o Solicitador com um novo prefill descarta vínculo, CD e atributo do rascunho anterior.
- Com CD oculta, o histórico do Teste Estendido para jogadores não mostra totais nem vereditos, e o lote inteiro de uma etapa é registrado de uma vez, sem revelar em qual rolagem o limiar secreto foi atingido.
- O painel do Teste Estendido não some mais ao recarregar (F5): o snapshot é gravado com um único `setFlag`, a persistência termina antes do aviso aos clientes e falhas de gravação são relatadas; o lote de uma sessão resolvida é registrado em ordem de rolagem com uma só gravação.
- Testes Opostos recusam ações de rodadas anteriores (botões do Popup e do Chat enviam a rodada exibida), o Lado B do prefill não cai mais no Lado A, e os dois lados não podem apontar para o mesmo alvo.
- A orientação do enriquecedor deixa claro que `<section class="secret">` não protege CDs em diários compartilhados: CDs secretas devem ficar em páginas visíveis só ao Mestre.
- Chave de Reflexos corrigida de `ref` para `refl` (conforme `tormenta20` 1.6.6/1.6.7).
- Regra padrão de 20/1 natural alinhada ao RAW de Tormenta20 JDA (p. 221) e tratamento seguro de testes sem CD (`dc == null`).
- Progresso de Teste Estendido refatorado para log ordenado de eventos com congelamento no primeiro limiar terminal.
- Perícias "Somente Treinado": o aviso "Não treinado" do Solicitador e o bloqueio no lançamento usam o campo correto (`trainedOnlyBlocked`); o Mestre pode marcar "Permitir não treinados", e "Rolar pelo PJ" ignora o bloqueio.
- Erros do Mestre, da sessão e do adaptador aparecem como mensagens traduzidas (pt-BR/en) no Chat, no Popup e no Solicitador, em vez de códigos crus.
- Testes de atributo somam os bônus oficiais do `tormenta20` 1.6.7 (`modificadores.atributos`: `geral`, `fisicos`, `mentais` e por atributo) via `getRollData()`.
- O Solicitador filtra modos por `SUPPORTED_MODES` (evitando selecionar modos não suportados).
- `CONFIG.T20.oficios` (um `Set` no 1.6.7) é reconhecido; perícias que não puderem ser preparadas são sinalizadas e o Mestre é avisado ao lançar, em vez de entrarem com modificador 0.
- Recarregar a página (F5) no modo Chat não repete mais o dado 3D de rolagens anteriores.
- Esforço em Grupo sem CD não mostra mais participantes "pendentes" depois que todos rolaram.
- Consultas ao Mestre expiram em 10 s; rolagens nunca esperam resolvedores manuais de dados; a sessão é ressincronizada quando o Mestre conecta depois dos jogadores; apenas o Mestre ativo vê o atalho e o botão do Solicitador; sessões encerradas antigas são descartadas (até 25).
- Tokens não vinculados não marcam mais o Ator-base como selecionado; a posse de participantes no Popup prioriza o `tokenUuid`, como no Chat.
- O card de Chat da Ajuda mostra o bônus acumulado e o botão "Travar ajuda e avançar" para o Mestre; com CD oculta, o Mestre vê o veredito secreto do grupo; ajudantes em resistências mantêm o 20/1 automático.
- Ao recarregar, o Mestre encerra os cards de sessões perdidas (sem botões mortos); a configuração de modo do log de Chat ficou oculta até haver mais de um modo.
- `tools/check.mjs` funciona em caminhos com espaços e valida todos os `lang/*.json` (JSON válido e paridade de chaves do `en.json`).
- Bônus de atributo usam os aliases oficiais `@atributo`, `@fisicos` e `@mentais` do `getRollData()` (com fallback para `modificadores.atributos`), sem contagem dupla, e somam frações antes de truncar.
- Rolagens usam a perícia/atributo/Ofício preparados para cada participante; prefill `ofic` + `oficioKey` seleciona o Ofício correspondente no Solicitador.
- Clientes já conectados animam a primeira rolagem recebida ao vivo, enquanto F5/reconexão continuam sem repetir dados; sessões grandes não perdem o rastreio de rolagens já exibidas.
- Ao ficar pronto, o Mestre ativo pede ressincronização aos clientes, e a ressincronização de um Mestre recém-conectado é repetida uma vez se ele ainda estiver inicializando.
- A varredura de cards órfãos considera os últimos 50 cards do Fatecast (até 500 mensagens), sem ser escondida por mensagens comuns.
- `evaluateGroupCheck` trata `status` como autoritativo (`skipped`, `pending`, `rolled`) sobre campos `rolled`/`skipped` desatualizados.
