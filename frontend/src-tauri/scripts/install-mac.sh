#!/usr/bin/env bash
# Build the release app and install it to /Applications.
#
# Signing: an ad-hoc signature changes on every build, so macOS drops the
# microphone / Automation / Contacts grants each time and denies them
# silently.  Signing with a stable certificate keeps the grants.  The
# identity comes from $APPLE_SIGNING_IDENTITY, else from the first line of
# ~/.openjarvis/signing-identity (kept out of the repo on purpose), else
# the build falls back to ad-hoc.
set -euo pipefail

FRONTEND="$(cd "$(dirname "$0")/../.." && pwd)"
APP_NAME="OpenJarvis.app"
BUNDLE="$FRONTEND/src-tauri/target/release/bundle/macos/$APP_NAME"
IDENTITY_FILE="$HOME/.openjarvis/signing-identity"

if [[ -z "${APPLE_SIGNING_IDENTITY:-}" && -f "$IDENTITY_FILE" ]]; then
  APPLE_SIGNING_IDENTITY="$(head -n1 "$IDENTITY_FILE")"
fi
if [[ -n "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  export APPLE_SIGNING_IDENTITY
  echo "Signing with: $APPLE_SIGNING_IDENTITY"
else
  echo "warning: no signing identity; ad-hoc signing will reset macOS permissions" >&2
fi

cd "$FRONTEND"
DEST="/Applications/$APP_NAME"
if [[ "${1:-}" == "--repair-live" ]]; then
  # Reuse the local build without requiring npm or cargo in Finder's PATH.
  if [[ -z "${APPLE_SIGNING_IDENTITY:-}" || "$APPLE_SIGNING_IDENTITY" == "-" ]]; then
    echo "Falta la identidad de firma de OpenJarvis. No se cambió la app." >&2
    exit 1
  fi
  codesign --verify --strict -R='identifier "com.openjarvis.desktop"' "$BUNDLE"
  if ! LC_ALL=C grep -aq OPENJARVIS_LIVE_TOKEN "$BUNDLE/Contents/MacOS/openjarvis-desktop"; then
    echo "Esta compilación no incluye Live. Ejecuta npm run install:mac desde frontend." >&2
    exit 1
  fi
else
  # Updater artifacts need the updater signing key, which local builds lack.
  npx tauri build --bundles app --config '{"bundle":{"createUpdaterArtifacts":false}}'
fi

# Stage on the destination volume. Leave the current installation untouched
# until the replacement is signed and satisfies the installed app's identity.
stage=$(mktemp -d /Applications/.openjarvis.XXXXXX)
next="$stage/$APP_NAME"
trap 'if [[ ! -e "$stage/previous" ]]; then rm -rf "$stage"; fi' EXIT
ditto "$BUNDLE" "$next"
if [[ "${1:-}" == "--repair-live" ]]; then
  codesign --force --sign "$APPLE_SIGNING_IDENTITY" --options runtime \
    --entitlements src-tauri/Entitlements.plist "$next"
fi
codesign --verify --strict "$next"
if [[ -d "$DEST" ]]; then
  requirement=$(codesign -d -r- "$DEST" 2>&1 | sed -n 's/^designated => //p')
  if [[ -n "$requirement" ]] && ! codesign --verify -R="$requirement" "$next"; then
    echo "La firma no coincide con la copia de Aplicaciones. No se cambió la app." >&2
    exit 1
  fi
  if pgrep -f '/Contents/MacOS/openjarvis-desktop( |$)' >/dev/null; then
    osascript -e 'quit app id "com.openjarvis.desktop"'
    for i in {1..20}; do
      pgrep -f '/Contents/MacOS/openjarvis-desktop( |$)' >/dev/null || break
      sleep 0.25
    done
    if pgrep -f '/Contents/MacOS/openjarvis-desktop( |$)' >/dev/null; then
      echo "Cierra OpenJarvis con ⌘Q y vuelve a intentarlo." >&2
      exit 1
    fi
  fi
  if [[ "${1:-}" == "--repair-live" ]]; then
    backup="$HOME/.openjarvis/OpenJarvis-$(date +%Y%m%d-%H%M%S).zip"
    ditto -c -k --keepParent "$DEST" "$backup"
    echo "Copia de seguridad guardada en $backup"
  fi
  mv "$DEST" "$stage/previous"
fi
if ! mv "$next" "$DEST"; then
  if [[ -d "$stage/previous" ]]; then mv "$stage/previous" "$DEST"; fi
  exit 1
fi
if [[ -d "$stage/previous" ]]; then rm -rf "$stage/previous"; fi
echo "Instalado $DEST"
if [[ "${1:-}" == "--repair-live" ]]; then
  log="$HOME/.openjarvis/logs/desktop-server.log"
  touch "$stage/start"
  open --env OPENJARVIS_CHECK_SCREEN=1 "$DEST"
  echo "Comprobando el permiso de Live sin capturar imágenes…"
  for i in {1..60}; do
    if [[ "$log" -nt "$stage/start" ]]; then
      if grep -q 'Live screen permission: granted' "$log"; then
        if grep -q '^Live active displays: 2$' "$log"; then
          echo "macOS confirmó el permiso y detectó dos pantallas. Elige En vivo → Ambas pantallas."
        else
          echo "macOS confirmó el permiso. Para compartir ambas pantallas, activa dos en modo extendido."
        fi
        exit 0
      elif grep -q 'Live screen permission: denied' "$log"; then
        echo "macOS denegó el acceso. En Grabación de pantalla, vuelve a agregar $DEST y reinicia OpenJarvis."
        exit 1
      fi
    fi
    sleep 1
  done
  echo "No se pudo comprobar el permiso. Revisa el inicio de OpenJarvis."
  exit 1
fi
open "$DEST"
