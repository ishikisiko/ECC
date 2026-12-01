#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 || $1 != --output-dir || $2 != /* ]]; then
  echo '用法：bash build.sh --output-dir /绝对路径/client' >&2
  exit 2
fi

target=$2
if [[ -e $target || -L $target ]]; then
  echo '目标目录已存在，请使用新的版本目录。' >&2
  exit 2
fi

patch_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
revision=ca81b7b97a1c4b91e5ac25768d0f6629f37732fd
if [[ $(node --version) != v26.13.1 ]]; then
  echo '请使用 Node.js 26.13.1 构建会话界面。' >&2
  exit 2
fi

build_root=$(mktemp -d "${TMPDIR:-/tmp}/ecc-t3-client.XXXXXXXX")
trap 'rm -rf -- "$build_root"' EXIT
git init -q "$build_root"
git -C "$build_root" fetch -q --depth=1 https://github.com/pingdotgg/t3code.git refs/tags/v0.1.12
if [[ $(git -C "$build_root" rev-parse 'FETCH_HEAD^{commit}') != "$revision" ]]; then
  echo 'T3 Code v0.1.12 源码与固定版本不一致。' >&2
  exit 1
fi
git -C "$build_root" checkout -q --detach "$revision"
git -C "$build_root" apply --unidiff-zero "$patch_dir/ecc-web.patch"
(
  cd -- "$build_root"
  if [[ $(pnpm --version) != 12.14.0 ]]; then
    echo '请使用 pnpm 12.14.0 构建会话界面。' >&2
    exit 2
  fi
  pnpm install --frozen-lockfile --ignore-scripts --filter '@t3tools/web...'
  APP_VERSION=0.1.12 T3CODE_WEB_SOURCEMAP=0 pnpm --filter @t3tools/web build
)

client="$build_root/apps/web/dist"
rm -f -- "$client/"{apple-touch-icon.png,favicon.ico,favicon-16x16.png,favicon-32x32.png,icon-192x192.png,icon-512x512.png}
install -m 644 "$build_root/LICENSE" "$client/t3-code-license.txt"
mkdir -p -- "$(dirname -- "$target")"
mv -T -- "$client" "$target"
