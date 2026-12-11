#!/usr/bin/env bash
# Builds and validates dist/module.zip and dist/module.json for a GitHub Release.
# Preserves other artifacts in dist/ (such as dist/fatecast/ used by `make deploy`).
set -euo pipefail
cd "$(dirname "$0")/.."

version=$(node -p 'require("./module.json").version')
url=$(node -p '(require("./module.json").url || "").replace(/\/$/, "")')
manifest=$(node -p 'require("./module.json").manifest || ""')
download=$(node -p 'require("./module.json").download || ""')

if [[ ! "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo "module.json: 'version' must be strict SemVer X.Y.Z (found: ${version})" >&2
  exit 1
fi

if [[ "$url" != https://* ]]; then
  echo "module.json: 'url' must be an https:// URL (found: ${url})" >&2
  exit 1
fi

expected_manifest="${url}/releases/latest/download/module.json"
if [[ "$manifest" != "$expected_manifest" ]]; then
  echo "module.json: 'manifest' must equal ${expected_manifest} (found: ${manifest})" >&2
  exit 1
fi

expected_download="${url}/releases/download/v${version}/module.zip"
if [[ "$download" != "$expected_download" ]]; then
  echo "module.json: 'download' must equal ${expected_download} (found: ${download})" >&2
  exit 1
fi

sources=(module.json LICENSE README.md CHANGELOG.md lang scripts styles templates assets)
for src in "${sources[@]}"; do
  if [[ ! -e "$src" ]]; then
    echo "package.sh: required source path missing: ${src}" >&2
    exit 1
  fi
done

mkdir -p dist
rm -f dist/module.zip dist/module.json
zip -qr dist/module.zip "${sources[@]}"
cp module.json dist/module.json

# Verify archive integrity, root manifest parity, and declared module.json assets.
unzip -tq dist/module.zip >/dev/null
cmp -s dist/module.json <(unzip -p dist/module.zip module.json) || {
  echo "package.sh: module.json inside dist/module.zip does not match dist/module.json" >&2
  exit 1
}

zip_entries=$(unzip -Z1 dist/module.zip)
node -e '
  const fs = require("node:fs");
  const m = JSON.parse(fs.readFileSync("dist/module.json", "utf8"));
  const entries = new Set(process.argv[1].split(/\r?\n/).filter(Boolean));
  const declared = [
    ...(m.esmodules || []),
    ...(m.styles || []),
    ...(m.languages || []).map((l) => l.path)
  ];
  const missing = declared.filter((p) => !entries.has(p));
  if (missing.length) {
    console.error("package.sh: files declared in module.json missing from zip:", missing.join(", "));
    process.exit(1);
  }
' "$zip_entries"

echo "dist/ ready for v${version} (module.json + module.zip verified)"
