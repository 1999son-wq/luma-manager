#!/usr/bin/env bash
# Releases LUMA Manager and every LUMA plug-in with a signed CEP panel, in
# order, in one command, on the developer's Mac:
#
#   ./tools/release-all.sh
#
#   1. LUMA Manager   (this folder, version from package.json)
#   2. LUMA Toolkit   (../mykit,          scripts/release-cep.sh)
#   3. LUMA Color     (../luma-color,     scripts/release.sh)
#   4. LUMA Particles (../luma-particles, scripts/release.sh)
#
# Each step is skipped when the published catalog already has that version,
# so after a failure, fix the cause and run it again: it carries on where it
# stopped. Before starting it brings every checkout up to date (main, no
# uncommitted changes), shows the plan, asks once to go ahead, and asks once
# for the catalog signing key passphrase and the ZXP certificate password;
# after that nothing else asks (the steps run with --yes).
#
# Paths for the builds and the certificate come from ~/.luma-release.env
# (see luma-color's README). Release notes: tools/release-notes.json for the
# manager and the Toolkit, packaging/release-notes.json in luma-color and
# luma-particles.
#
# Options: --base DIR (folder holding the four checkouts; default: the one
# holding this one), --yes (do not ask to go ahead).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BASE="$(dirname "$ROOT")"
ASK=1
while [[ $# -gt 0 ]]; do
    case "$1" in
        --base) BASE="$(cd "${2:?}" && pwd)"; shift ;;
        --yes) ASK=0 ;;
        -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
        *) echo "Unknown option: $1" >&2; exit 2 ;;
    esac
    shift
done
die() { echo "$1" >&2; exit 1; }
step() { printf '\n==== %s\n' "$1"; }

[[ -f "$HOME/.luma-release.env" ]] && . "$HOME/.luma-release.env"
if [[ -z "${NODE:-}" ]]; then
    if command -v node >/dev/null 2>&1; then NODE=node
    else NODE="$(ls -d "$HOME"/.local/node-*/bin/node 2>/dev/null | tail -1)"; fi
fi
[[ -n "${NODE:-}" ]] || die "node not found; set NODE."
export NODE
command -v gh >/dev/null 2>&1 || die "gh (GitHub CLI) not found."

MYKIT="$BASE/mykit" COLOR="$BASE/luma-color" PARTICLES="$BASE/luma-particles"
for dir in "$ROOT" "$MYKIT" "$COLOR" "$PARTICLES"; do
    [[ -d "$dir/.git" ]] || die "No checkout at $dir (use --base)."
    [[ "$(git -C "$dir" branch --show-current)" == main ]] || die "$dir is not on main: git -C \"$dir\" checkout main"
    [[ -z "$(git -C "$dir" status --porcelain)" ]] || die "$dir has uncommitted changes."
done
if [[ -z "${LUMA_RELEASE_ALL_UPDATED:-}" ]]; then
    step "Updating the checkouts"
    for dir in "$ROOT" "$MYKIT" "$COLOR" "$PARTICLES"; do
        git -C "$dir" pull --quiet --ff-only origin main || die "Could not update $dir."
        echo "$(basename "$dir"): $(git -C "$dir" log -1 --format='%h %s')"
    done
    # This script may itself have changed; run the updated one.
    export LUMA_RELEASE_ALL_UPDATED=1
    exec bash "$ROOT/tools/release-all.sh" --base "$BASE" $([[ $ASK -eq 0 ]] && echo --yes)
fi

V_MANAGER="$("$NODE" -p "require('$ROOT/package.json').version")"
V_MYKIT="$(sed -n 's/^MyKit.version = "\(.*\)";/\1/p' "$MYKIT/hosts/shared/MyKit_lib.jsxinc")"
V_COLOR="$(sed -n 's/^#define LUMA_PLUGIN_VERSION "\([^"]*\)".*/\1/p' "$COLOR/native/LUMAColorVersion.h")"
V_PARTICLES="$(sed -n 's/^project(LumaParticles VERSION \([0-9.]*\).*/\1/p' "$PARTICLES/CMakeLists.txt")"
for v in "$V_MANAGER" "$V_MYKIT" "$V_COLOR" "$V_PARTICLES"; do [[ -n "$v" ]] || die "Could not read a version."; done

# What the published catalog has now (read through the API: no cache delay).
published() {
    gh api -H 'Accept: application/vnd.github.raw' 'repos/1999son-wq/luma-releases/contents/catalog.json?ref=main' \
        | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const c=JSON.parse(s),id=process.argv[1];
            const v=id==="manager"?(c.manager||{}).latestVersion:([...c.plugins,...(c.apps||[])].find(p=>p.id===id)||{}).version;console.log(v||"")})' "$1"
}
notes() {
    "$NODE" -e 'const n=(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))[process.argv[2]]||{})[process.argv[3]];
        const gap=["ko","en","ja"].filter(l=>!(n&&typeof n[l]==="string"&&n[l].trim()));
        if(gap.length){console.error(`Release notes for ${process.argv[2]} ${process.argv[3]} in ${process.argv[1]} lack ${gap.join(", ")}`);process.exit(1)}
        for(const l of ["ko","en","ja"])process.stdout.write(`--notes-${l}\0${n[l]}\0`)' "$ROOT/tools/release-notes.json" "$1" "$2"
}

NAMES=("LUMA Manager" "LUMA Toolkit" "LUMA Color" "LUMA Particles")
IDS=(manager mykit luma-color luma-particles)
VERSIONS=("$V_MANAGER" "$V_MYKIT" "$V_COLOR" "$V_PARTICLES")
TODO=()
step "Plan"
for i in 0 1 2 3; do
    live="$(published "${IDS[$i]}")" || die "Could not read the published catalog (gh auth status?)."
    if [[ "$live" == "${VERSIONS[$i]}" ]]; then
        echo "  ${NAMES[$i]} ${VERSIONS[$i]}: already published, skipped"
    else
        echo "  ${NAMES[$i]} ${live:-(none)} -> ${VERSIONS[$i]}"
        TODO+=("$i")
    fi
done
[[ ${#TODO[@]} -gt 0 ]] || { echo "Everything is already published."; exit 0; }

# Check the notes before anything is uploaded: all three languages, and not
# the previous version's (release.mjs notes shows them and stops otherwise).
MANAGER_NOTES=() MYKIT_NOTES=()
for i in "${TODO[@]}"; do
    step "Release notes: ${NAMES[$i]} ${VERSIONS[$i]}"
    "$NODE" "$ROOT/tools/release.mjs" notes --id "${IDS[$i]}" --version "${VERSIONS[$i]}" --base "$BASE" \
        || die "Fix the release notes of ${NAMES[$i]} ${VERSIONS[$i]} first."
    case $i in
        0) while IFS= read -r -d '' x; do MANAGER_NOTES+=("$x"); done < <(notes manager "$V_MANAGER"); [[ ${#MANAGER_NOTES[@]} -eq 6 ]] || exit 1 ;;
        1) while IFS= read -r -d '' x; do MYKIT_NOTES+=("$x"); done < <(notes mykit "$V_MYKIT"); [[ ${#MYKIT_NOTES[@]} -eq 6 ]] || exit 1 ;;
        2) grep -q "\"$V_COLOR\"" "$COLOR/packaging/release-notes.json" || die "No notes for $V_COLOR in luma-color/packaging/release-notes.json." ;;
        3) grep -q "\"$V_PARTICLES\"" "$PARTICLES/packaging/release-notes.json" || die "No notes for $V_PARTICLES in luma-particles/packaging/release-notes.json." ;;
    esac
done

if [[ $ASK -eq 1 ]]; then
    read -r -p "Publish the above to customers? (y) " answer </dev/tty || die "No terminal to ask; use --yes."
    [[ "$answer" == y || "$answer" == Y ]] || die "Cancelled."
fi

# Asked once here and handed to every step through the environment only.
if [[ -z "${LUMA_SIGNING_PASSPHRASE:-}" ]]; then
    read -r -s -p "Catalog signing key passphrase: " LUMA_SIGNING_PASSPHRASE </dev/tty || die "No terminal to ask; set LUMA_SIGNING_PASSPHRASE."
    echo >&2
    [[ -n "$LUMA_SIGNING_PASSPHRASE" ]] || die "Empty passphrase."
fi
export LUMA_SIGNING_PASSPHRASE
if [[ " ${TODO[*]} " =~ [123] && -z "${LUMA_ZXP_PASSWORD:-}" ]]; then
    read -r -s -p "ZXP certificate password: " LUMA_ZXP_PASSWORD </dev/tty || die "No terminal to ask; set LUMA_ZXP_PASSWORD."
    echo >&2
    [[ -n "$LUMA_ZXP_PASSWORD" ]] || die "Empty password."
fi
export LUMA_ZXP_PASSWORD="${LUMA_ZXP_PASSWORD:-}"

for i in "${TODO[@]}"; do
    step "${NAMES[$i]} ${VERSIONS[$i]}"
    case $i in
        0) (cd "$ROOT" && "$NODE" tools/release.mjs manager --version "$V_MANAGER" "${MANAGER_NOTES[@]}" --yes) ;;
        1) (cd "$MYKIT" && bash scripts/release-cep.sh --manager "$ROOT" "${MYKIT_NOTES[@]}" --yes) ;;
        2) (cd "$COLOR" && bash scripts/release.sh --manager "$ROOT" --yes) ;;
        3) (cd "$PARTICLES" && bash scripts/release.sh --manager "$ROOT" --yes) ;;
    esac || die "${NAMES[$i]} stopped. Fix the cause and run ./tools/release-all.sh again: published steps are skipped."
    [[ "$(published "${IDS[$i]}")" == "${VERSIONS[$i]}" ]] || die "${NAMES[$i]} ${VERSIONS[$i]} is not in the published catalog yet; run ./tools/release-all.sh again in a few minutes."
done
step "Done"
for i in 0 1 2 3; do echo "  ${NAMES[$i]} $(published "${IDS[$i]}")"; done
