#!/usr/bin/env bash
# Stage the runtime files, stamp the release version, and package them for deployment.
set -euo pipefail
version="${1:-local}"
[[ "$version" =~ ^[a-zA-Z0-9._-]{1,100}$ ]] || { echo 'Invalid release version' >&2; exit 1; }
mkdir -p dist
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
# Explicit allowlist: no credentials, dev dependencies, IaC or .git in production.
cp index.js package.json package-lock.json Procfile "$stage/"
cp -R src views css lib "$stage/"
if [[ -d public ]]; then cp -R public "$stage/public"; fi
cp -R .ebextensions "$stage/.ebextensions"
printf '{"version":"%s"}\n' "$version" > "$stage/version.json"
output="$PWD/dist/application.zip"
rm -f "$output"
(cd "$stage" && zip -qr "$output" .)
unzip -tq "$output"
