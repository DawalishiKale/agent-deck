#!/usr/bin/env bash
set -euo pipefail

REPO="DawalishiKale/agent-deck"
BIN_NAME="deck"
INSTALL_DIR="${AGENT_DECK_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${VERSION:-}"
BINARY_PATH=""

usage() {
  cat <<EOF
Agent Deck Installer

Usage: install.sh [options]

Options:
  -h, --help               Show this help message
  -v, --version <version>  Install a specific version (e.g. 0.2.0 or v0.2.0)
  -d, --dir <path>         Install directory (default: ~/.local/bin)
  -b, --binary <path>      Install from a local binary instead of downloading

Examples:
  curl -fsSL https://raw.githubusercontent.com/${REPO}/main/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/${REPO}/main/install.sh | bash -s -- --version 0.2.0
  ./install.sh --binary ./dist/deck
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    -v|--version)
      [[ -n "${2:-}" ]] || { echo "Error: --version requires an argument" >&2; exit 1; }
      VERSION="$2"
      shift 2
      ;;
    -d|--dir)
      [[ -n "${2:-}" ]] || { echo "Error: --dir requires an argument" >&2; exit 1; }
      INSTALL_DIR="$2"
      shift 2
      ;;
    -b|--binary)
      [[ -n "${2:-}" ]] || { echo "Error: --binary requires an argument" >&2; exit 1; }
      BINARY_PATH="$2"
      shift 2
      ;;
    *)
      echo "Error: unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

mkdir -p "$INSTALL_DIR"

if [[ -n "$BINARY_PATH" ]]; then
  [[ -f "$BINARY_PATH" ]] || { echo "Error: binary not found: $BINARY_PATH" >&2; exit 1; }
  install -m 755 "$BINARY_PATH" "${INSTALL_DIR}/${BIN_NAME}"
  echo "Installed ${BIN_NAME} -> ${INSTALL_DIR}/${BIN_NAME}"
  "${INSTALL_DIR}/${BIN_NAME}" --version
  exit 0
fi

OS="$(uname -s)"
if [[ "$OS" != "Linux" ]]; then
  echo "Error: Agent Deck currently ships prebuilt binaries for Linux only (detected: ${OS})." >&2
  exit 1
fi

ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *)
    echo "Error: unsupported architecture: ${ARCH_RAW}" >&2
    exit 1
    ;;
esac

for cmd in curl tar sha256sum; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "Error: required command not found: $cmd" >&2; exit 1; }
done

if [[ -z "$VERSION" ]]; then
  VERSION="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
    | head -n 1)"
  if [[ -z "$VERSION" ]]; then
    echo "Error: failed to resolve latest release from GitHub (${REPO})." >&2
    exit 1
  fi
fi

TAG="v${VERSION#v}"
ASSET="agent-deck-${TAG}-linux-${ARCH}.tar.gz"
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading ${ASSET}..."
curl -fsSL "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/${ASSET}"
curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${TMP_DIR}/SHA256SUMS.txt"

echo "Verifying checksum..."
(cd "$TMP_DIR" && grep -F " ${ASSET}" SHA256SUMS.txt | sha256sum -c -)

tar -xzf "${TMP_DIR}/${ASSET}" -C "$TMP_DIR"
install -m 755 "${TMP_DIR}/${BIN_NAME}" "${INSTALL_DIR}/${BIN_NAME}"

echo "Installed ${BIN_NAME} ${TAG} -> ${INSTALL_DIR}/${BIN_NAME}"
"${INSTALL_DIR}/${BIN_NAME}" --version

case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    echo ""
    echo "Add ${INSTALL_DIR} to your PATH to run '${BIN_NAME}' from anywhere:"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
