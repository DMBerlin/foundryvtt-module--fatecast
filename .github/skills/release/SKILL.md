---
name: release
description: >-
  Publica uma nova versão do Fatecast (DMBerlin/foundryvtt-module--fatecast) de ponta a
  ponta: anuncia a intenção, resolve os pontos abertos com o usuário (versão
  SemVer e compatibilidade declarada com o Foundry VTT e Tormenta20), move Unreleased do
  CHANGELOG para a versão com a linha de compatibilidade, cria o commit e a tag
  assinada vX.Y.Z, faz o push atômico que dispara o workflow Release e acompanha
  o pipeline até o manifesto público do Foundry servir a nova versão. Use quando
  o usuário pedir release, nova versão, tag ou publicação.
---

# release

Leia a skill `commit` antes de começar. Trabalhe **somente** na worktree `main`.

## Política de versões

- O módulo **Fatecast** (solicitador de testes para Tormenta20 no Foundry VTT v14+) segue **SemVer estrito (`X.Y.Z`)** (sem zeros à esquerda).
- A compatibilidade com o core do Foundry VTT e o sistema Tormenta20 é **documentada**, não codificada no número:
  - no `module.json`: `compatibility` (`minimum`, `verified` e opcionalmente `maximum`) e `relationships.systems[0]` (`tormenta20`);
  - no `CHANGELOG.md`: cada versão começa com a linha `**Compatibilidade:** Foundry VTT (…) · Tormenta20 (…)` gravada pelo `tools/changelog.mjs release`;
  - na GitHub Release: título `vX.Y.Z · Foundry VTT <verified>` e a mesma linha nas notas.
- Tags publicadas são imutáveis: nunca mova nem reutilize uma tag que já foi enviada.

## 1. Anunciar a intenção

Antes de qualquer comando que altere algo, diga ao usuário, em poucas linhas, o que vai acontecer: as fases desta skill e que, ao final, a release ficará pública e o manifesto (`releases/latest/download/module.json`) passará a servi-la a todos os mundos que instalaram o módulo.

## 2. Levantar o estado (somente leitura)

```bash
export GH_TOKEN="${GH_TOKEN:-$(gh auth token --user DMBerlin)}"
git status --short                                         # precisa estar vazio
git fetch -q origin --tags
git rev-list --left-right --count origin/main...main       # esperado "0 0" (ou "0 N" ao retomar preparo local)
git tag --list 'v*' --sort=-v:refname | head -n 5
node tools/changelog.mjs next                              # versão sugerida
node tools/changelog.mjs compat                            # compatibilidade declarada
node -p 'JSON.stringify(require("./module.json").compatibility)'
curl -s -m 5 "${FOUNDRY_URL:-http://localhost:30000}/api/status"; echo
gh run list -R DMBerlin/foundryvtt-module--fatecast --workflow release.yml --limit 3
make check
```

Bloqueios (pare e explique; não siga para a fase 3):
- árvore suja (`git status --short` não vazio);
- `origin/main` à frente da `main` local (`left > 0` — faça pull/rebase antes);
- `main` à frente de `origin/main` com commits não relacionados à preparação da release;
- `Unreleased` vazio em `CHANGELOG.md` (exceto ao retomar apenas o push de uma tag já cortada localmente);
- `make check` falhando;
- um workflow `Release` ainda em execução.

## 3. Pontos abertos e versão

Mostre ao usuário, de forma compacta:
- as entradas de `Unreleased`, agrupadas por seção (contagem e resumo);
- a versão sugerida e o motivo;
- a compatibilidade declarada no `module.json`, comparada com o core do Foundry em execução (se disponível).

Faça **uma única** pergunta com versão, compatibilidade (só se houver divergência) e publicar agora vs só preparar localmente.

## 4. Cortar a versão

```bash
node tools/changelog.mjs release <x.y.z>
node tools/changelog.mjs notes <x.y.z>
make package && rm -f dist/module.zip dist/module.json
make check
git add CHANGELOG.md module.json
git commit -m "chore(release): v<x.y.z>"
git tag -s v<x.y.z> -m "v<x.y.z>"
git log -1 --format='%G? %h %s' && git tag -v v<x.y.z> >/dev/null && echo "tag assinada OK"
```

## 5. Disparar e acompanhar o pipeline

```bash
git push --atomic origin main v<x.y.z>
```

Acompanhe até o fim:

```bash
run=""
for i in 1 2 3 4 5 6; do
  run=$(gh run list -R DMBerlin/foundryvtt-module--fatecast --workflow release.yml --branch v<x.y.z> --limit 1 --json databaseId -q '.[0].databaseId' 2>/dev/null || true)
  [ -n "$run" ] && break
  sleep 3
done
gh run watch "$run" -R DMBerlin/foundryvtt-module--fatecast --exit-status --interval 5 > /dev/null
gh release view v<x.y.z> -R DMBerlin/foundryvtt-module--fatecast --json name,url,assets -q '"\(.name) · \([.assets[].name] | join(", ")) · \(.url)"'
gh api repos/DMBerlin/foundryvtt-module--fatecast/releases/latest -q '"latest=\(.tag_name)"'
curl -fsSL --max-time 20 https://github.com/DMBerlin/foundryvtt-module--fatecast/releases/latest/download/module.json | node -p 'JSON.parse(require("fs").readFileSync(0)).version'
```

## 6. Manifesto e Entrega

Entregue a versão, commit, tag, link da release, notas e a URL do manifesto público:
- `https://github.com/DMBerlin/foundryvtt-module--fatecast/releases/latest/download/module.json`
