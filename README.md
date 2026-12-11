# Fatecast

Solicitador de testes cinematográfico inspirado em *Baldur's Gate 3* para **Tormenta20** no **Foundry VTT v14+**.

## Recursos Planejados (v1)

- **Modos de teste nativos de Tormenta20 (JDA):**
  - Individual (Perícias, Atributos e atalho rápido para Resistências)
  - Esforço Individual em Grupo (N PJs simultâneos)
  - Teste com Ajuda em 2 Fases (regra oficial CD 10: `+1` base e `+1` extra a cada `+10`)
  - Teste Oposto (PJ vs NPC ou PJ vs PJ, com desempate oficial T20)
  - Teste Estendido / Complexo (tracker persistente/minimizável de X sucessos antes de 3 falhas)
- **Dois modos de entrega:** Card ágil no **Chat** ou **Popup BG3** sincronizado com animação de empilhamento de bônus e áudio CC0.
- **Dado 3D híbrido:** usa o dado personalizado do jogador via **Dice So Nice!** quando ativo, com fallback nativo em SVG/CSS.
- **Integração com ficha T20:** atributo alternativo, *Somente Treinado*, *Escolher 10*, `2d20kh/kl`, poderes clássicos de PM (*Sortudo*, *Engenhosidade*, *Orgulho*, *Foco em Perícia*) e gasto livre de PM.
- **QoL do Mestre:** Toggle de CD Oculta, prévia dos bônus dos PJs, controle de PJ ausente e enricher `@Fatecast[...]` em Diários.

Consulte [`docs/BLUEPRINT.md`](docs/BLUEPRINT.md) para a especificação técnica completa.

## Compatibilidade

- **Foundry VTT:** `14` (verificado em `14.370`)
- **Sistema:** `tormenta20` (`1.6.6+`, verificado em `1.6.7`)
- **Recomendado (opcional):** `dice-so-nice`

## Desenvolvimento Local

```bash
make check    # Valida manifesto, i18n, sintaxe JS e testes unitários
make link     # Cria symlink no Foundry local (reload instantâneo com F5)
make package  # Empacota dist/module.zip e dist/module.json para release
```

## Licença

[MIT](LICENSE)
