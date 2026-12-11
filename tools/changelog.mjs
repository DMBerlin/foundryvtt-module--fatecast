#!/usr/bin/env node
/**
 * CHANGELOG.md helpers (Keep a Changelog; one Portuguese line per entry).
 *
 *   node tools/changelog.mjs add <Section> "<entry>"   Adds an entry to "## Unreleased".
 *   node tools/changelog.mjs next                      Prints the suggested next version.
 *   node tools/changelog.mjs release <x.y.z> [date]    Moves Unreleased into "## vx.y.z - date" with the compatibility
 *                                                      declared in module.json; updates module.json.
 *   node tools/changelog.mjs compat                    Prints the compatibility line of module.json.
 *   node tools/changelog.mjs notes <x.y.z>             Prints the body of "## vx.y.z" (release notes).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SECTIONS = ["Added", "Changed", "Fixed", "Security", "Removed"];
const UNRELEASED = "## Unreleased";
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidSemver(version) {
  return typeof version === "string" && SEMVER.test(version);
}

export function compareSemver(a, b) {
  if (!isValidSemver(a) || !isValidSemver(b)) {
    throw new Error(`Invalid SemVer comparison: "${a}" vs "${b}"`);
  }
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function isValidIsoDate(date) {
  if (typeof date !== "string" || !ISO_DATE.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

/** Splits the changelog into the preamble and "## " blocks. */
function blocks(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out = [{ heading: null, lines: [] }];
  for (const line of lines) {
    if (line.startsWith("## ")) out.push({ heading: line.trim(), lines: [] });
    else out.at(-1).lines.push(line);
  }
  return out;
}

function join(parts) {
  const text = parts
    .map((b) => (b.heading ? [b.heading, ...b.lines] : b.lines).join("\n").replace(/\n+$/, ""))
    .join("\n\n");
  return `${text}\n`;
}

function unreleased(parts) {
  const matches = parts.filter((b) => b.heading === UNRELEASED);
  if (matches.length === 0) throw new Error(`CHANGELOG.md: "${UNRELEASED}" heading not found`);
  if (matches.length > 1) throw new Error(`CHANGELOG.md: duplicate "${UNRELEASED}" headings found`);
  return matches[0];
}

function releasedVersions(parts) {
  const versions = [];
  for (const b of parts) {
    if (!b.heading) continue;
    const match = b.heading.match(/^## v(\S+) - /);
    if (match && isValidSemver(match[1])) versions.push(match[1]);
  }
  return versions;
}

/** Entries ("- ...") of the Unreleased block, grouped by section. */
export function unreleasedEntries(text) {
  const result = {};
  let section = null;
  for (const line of unreleased(blocks(text)).lines) {
    const heading = line.match(/^### (.+)$/);
    if (heading) {
      section = heading[1].trim();
      if (!SECTIONS.includes(section)) {
        throw new Error(`Unknown section "${section}" in Unreleased (use: ${SECTIONS.join(", ")})`);
      }
    } else if (section && line.startsWith("- ")) {
      const value = line.slice(2).trim();
      if (!value) throw new Error("CHANGELOG.md: empty entry in Unreleased");
      (result[section] ??= []).push(value);
    } else if (line.trim()) {
      throw new Error(`CHANGELOG.md: unexpected line in Unreleased (one "- " line per entry): ${line}`);
    }
  }
  return result;
}

export function addEntry(text, section, entry) {
  if (!SECTIONS.includes(section)) throw new Error(`Unknown section "${section}" (use: ${SECTIONS.join(", ")})`);
  const value = entry.trim().replace(/^- /, "");
  if (!value || value.includes("\n")) throw new Error("Entry must be a single non-empty line");

  const parts = blocks(text);
  const block = unreleased(parts);
  const entries = unreleasedEntries(text);
  (entries[section] ??= []).push(value);

  const lines = [""];
  for (const name of SECTIONS) {
    if (!entries[name]?.length) continue;
    lines.push(`### ${name}`, "", ...entries[name].map((e) => `- ${e}`), "");
  }
  block.lines = lines;
  return join(parts);
}

/** Suggests the next version from the Unreleased sections. `lastTag` is "x.y.z" or null (never released). */
export function nextVersion(text, lastTag, currentVersion) {
  const entries = unreleasedEntries(text);
  if (!Object.keys(entries).length) throw new Error("Unreleased is empty: nothing to release");
  if (!lastTag) {
    if (!isValidSemver(currentVersion)) throw new Error(`Invalid current version "${currentVersion}"`);
    return currentVersion;
  }
  if (!isValidSemver(lastTag)) throw new Error(`Invalid lastTag "${lastTag}"`);
  const [major, minor, patch] = lastTag.split(".").map(Number);
  const breaking = entries.Removed?.length || Object.values(entries).flat().some((e) => /BREAKING/.test(e));
  if (breaking) return major === 0 ? `0.${minor + 1}.0` : `${major + 1}.0.0`;
  if (entries.Added?.length || entries.Changed?.length) return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/** One-line summary of the compatibility declared in module.json, recorded in every released version. */
export function compatibilityLine(manifest) {
  const range = (c = {}) => {
    const parts = [];
    if (c.minimum) parts.push(`mínimo ${c.minimum}`);
    if (c.verified) parts.push(`verificado ${c.verified}`);
    if (c.maximum) parts.push(`máximo ${c.maximum}`);
    return parts.length ? ` (${parts.join(", ")})` : "";
  };
  if (!manifest.compatibility?.verified) {
    throw new Error("module.json: compatibility.verified is required");
  }
  const t20 = manifest.relationships?.systems?.find((s) => s.id === "tormenta20");
  const t20Part = t20?.compatibility ? ` · Tormenta20${range(t20.compatibility)}` : "";
  return `**Compatibilidade:** Foundry VTT${range(manifest.compatibility)}${t20Part}`;
}

export function cutRelease(text, version, date, compatibility) {
  if (!isValidSemver(version)) throw new Error(`Invalid version "${version}"`);
  if (!isValidIsoDate(date)) throw new Error(`Invalid ISO date "${date}" (expected YYYY-MM-DD)`);
  const parts = blocks(text);
  if (parts.some((b) => b.heading?.startsWith(`## v${version} `))) throw new Error(`v${version} already exists`);
  const existing = releasedVersions(parts);
  if (existing.length) {
    const highest = existing.sort(compareSemver).at(-1);
    if (compareSemver(version, highest) <= 0) {
      throw new Error(`Version ${version} must be greater than latest released version ${highest}`);
    }
  }
  if (!Object.keys(unreleasedEntries(text)).length) throw new Error("Unreleased is empty: nothing to release");
  const index = parts.indexOf(unreleased(parts));
  const lines = compatibility ? ["", compatibility, ...parts[index].lines] : parts[index].lines;
  const released = { heading: `## v${version} - ${date}`, lines };
  parts.splice(index, 1, { heading: UNRELEASED, lines: [""] }, released);
  return join(parts);
}

export function releaseNotes(text, version) {
  if (!isValidSemver(version)) throw new Error(`Invalid version "${version}"`);
  const block = blocks(text).find((b) => b.heading?.startsWith(`## v${version} `));
  if (!block) throw new Error(`v${version} not found in CHANGELOG.md`);
  return `${block.lines.join("\n").trim()}\n`;
}

export function updateManifest(manifest, version) {
  if (!isValidSemver(version)) throw new Error(`Invalid version "${version}"`);
  if (typeof manifest.url !== "string" || !manifest.url.startsWith("https://")) {
    throw new Error("module.json: valid https 'url' is required");
  }
  const base = manifest.url.replace(/\/$/, "");
  return { ...manifest, version, download: `${base}/releases/download/v${version}/module.zip` };
}

/* -------------------------------------------- */
/*  CLI                                         */
/* -------------------------------------------- */

function lastTag() {
  const raw = execFileSync("git", ["tag", "--list", "v*"], {
    stdio: ["ignore", "pipe", "pipe"],
  })
    .toString()
    .trim();
  if (!raw) return null;
  const stable = raw
    .split(/\r?\n/)
    .map((t) => t.trim().replace(/^v/, ""))
    .filter((v) => isValidSemver(v));
  if (!stable.length) return null;
  return stable.sort(compareSemver).at(-1);
}

function main([command, ...args]) {
  const changelog = readFileSync("CHANGELOG.md", "utf8");
  const manifest = JSON.parse(readFileSync("module.json", "utf8"));
  switch (command) {
    case "add":
      writeFileSync("CHANGELOG.md", addEntry(changelog, args[0], args.slice(1).join(" ")));
      break;
    case "next":
      console.log(nextVersion(changelog, lastTag(), manifest.version));
      break;
    case "release": {
      const [version, date = new Date().toISOString().slice(0, 10)] = args;
      const nextChangelog = cutRelease(changelog, version, date, compatibilityLine(manifest));
      const nextManifest = `${JSON.stringify(updateManifest(manifest, version), null, 2)}\n`;
      writeFileSync("CHANGELOG.md", nextChangelog);
      writeFileSync("module.json", nextManifest);
      console.log(`CHANGELOG.md and module.json updated for v${version}`);
      break;
    }
    case "compat":
      console.log(compatibilityLine(manifest));
      break;
    case "notes":
      process.stdout.write(releaseNotes(changelog, args[0]));
      break;
    default:
      console.error("Usage: changelog.mjs add <Section> <entry> | next | release <x.y.z> [date] | compat | notes <x.y.z>");
      process.exit(2);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
