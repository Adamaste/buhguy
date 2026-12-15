#!/bin/bash
set -euo pipefail
root=$1
sha=$2
hash=$3
action=$4
[[ $sha =~ ^[a-f0-9]{40}$ && $hash =~ ^[a-f0-9]{64}$ ]]
stage=$root/.staging-$sha
target=$root/$sha
if [[ $action == publish ]]; then
  if [[ ! -d $target ]]; then
    mkdir "$stage"
    tar -xzf "$5" -C "$stage" --no-same-owner --same-permissions
    target=$stage
  fi
  node "$target/deploy/runtime-release.mjs" publish --release-root "$root" --sha "$sha" --manifest-sha256 "$hash" --minimum-free-bytes "${MIN_BYTES:-1610612736}" --minimum-free-inodes 12000
else
  [[ $action == activate || $action == rollback ]]
  args=()
  if [[ -L $root/current ]]; then
    args+=(--previous-manifest-sha256 "$(sha256sum "$root/current/release-manifest.json" | cut -d' ' -f1)")
  fi
  node "$target/deploy/runtime-release.mjs" "$action" --release-root "$root" --sha "$sha" --manifest-sha256 "$hash" "${args[@]}"
fi
