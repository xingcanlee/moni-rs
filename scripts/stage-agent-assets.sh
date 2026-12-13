#!/bin/bash
# Publish only verified, versioned assets. Routers can then install without reaching GitHub.
set -euo pipefail
tag=${1:?expected a stable release tag}
[[ "$tag" =~ ^v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$ ]]
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
gh release download "$tag" --dir "$work" --pattern SHA256SUMS --pattern SHA256SUMS.sig \
  --pattern moni-agent-linux-amd64 --pattern moni-agent-linux-arm64
openssl dgst -sha256 -verify scripts/release-public.pem -signature "$work/SHA256SUMS.sig" "$work/SHA256SUMS"
for asset in moni-agent-linux-amd64 moni-agent-linux-arm64; do
  # Never let manifest paths select files on the runner.
  checksum=$(sha256sum < "$work/$asset")
  grep -Fxq "${checksum%% *}  $asset" "$work/SHA256SUMS"
done
dest="web/dist/agent/$tag"
mkdir -p "$dest"
cp "$work"/{SHA256SUMS,SHA256SUMS.sig,moni-agent-linux-amd64,moni-agent-linux-arm64} "$dest/"
