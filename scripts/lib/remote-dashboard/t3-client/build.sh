#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo '用法：build.sh --output-dir /绝对路径/client [--source-dir /隔离的T3源码目录] [--prepare-only]' >&2
}

target=''
source_root=''
prepare_only=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --output-dir|--source-dir)
      if [[ $# -lt 2 || $2 != /* ]]; then usage; exit 2; fi
      if [[ $1 == --output-dir ]]; then target=$2; else source_root=$2; fi
      shift 2
      ;;
    --prepare-only) prepare_only=1; shift ;;
    *) usage; exit 2 ;;
  esac
done
if [[ -z $target || -e $target || -L $target ]]; then usage; exit 2; fi
if [[ $prepare_only != 1 && ( $(node --version) != v26.13.1 || $(pnpm --version) != 12.14.0 ) ]]; then
  echo '请使用 Node.js 26.13.1 与 pnpm 12.14.0。' >&2
  exit 2
fi

patch_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
revision=ca81b7b97a1c4b91e5ac25768d0f6629f37732fd
temporary_source=''
cleanup() {
  if [[ -n $temporary_source ]]; then rm -rf -- "$temporary_source"; fi
}
trap cleanup EXIT
if [[ -z $source_root ]]; then
  temporary_source=$(mktemp -d "${TMPDIR:-/tmp}/ecc-t3-client.XXXXXXXX")
  source_root=$temporary_source
  git init -q "$source_root"
  git -C "$source_root" fetch -q --depth=1 https://github.com/pingdotgg/t3code.git refs/tags/v0.1.12
  git -C "$source_root" checkout -q --detach FETCH_HEAD
fi
if [[ $(git -C "$source_root" rev-parse HEAD) != "$revision" ]]; then
  echo 'T3Code 源码与固定的 0.1.12 版本不一致。' >&2
  exit 1
fi

# Apply to a disposable checkout. Keep the shared, dependency-populated reference intact.
if [[ $(realpath "$source_root") == /home/ubuntu/.cache/ecc-t3-build-tools/work/ecc-t3-client.JS5yKfli ]]; then
  echo '请把缓存源码复制到独立构建目录后再运行。' >&2
  exit 2
fi
if ! git -C "$source_root" apply --reverse --check "$patch_dir/ecc-native.patch" >/dev/null 2>&1; then
  if ! git -C "$source_root" apply --reverse --check --unidiff-zero "$patch_dir/ecc-web.patch" >/dev/null 2>&1; then
    git -C "$source_root" apply --unidiff-zero "$patch_dir/ecc-web.patch"
  fi
  git -C "$source_root" apply "$patch_dir/ecc-native.patch"
fi
for overlay_patch in ecc-uploads.patch ecc-workflows.patch ecc-boot.patch ecc-branches.patch ecc-tools.patch ecc-right-panel.patch ecc-history.patch; do
  if ! git -C "$source_root" apply --reverse --check "$patch_dir/$overlay_patch" >/dev/null 2>&1; then
    git -C "$source_root" apply "$patch_dir/$overlay_patch"
  fi
done
cp -a -- "$patch_dir/overlay/." "$source_root/"
if [[ $prepare_only == 1 ]]; then
  # The caller owns a supplied source directory and can inspect it before the build.
  if [[ -n $temporary_source ]]; then
    echo '--prepare-only 需要同时指定 --source-dir。' >&2
    exit 2
  fi
  echo "$source_root"
  exit 0
fi

(
  cd -- "$source_root"
  pnpm install --frozen-lockfile --ignore-scripts --filter '@t3tools/web...'
  export RAYON_NUM_THREADS=${RAYON_NUM_THREADS:-2}
  export UV_THREADPOOL_SIZE=${UV_THREADPOOL_SIZE:-2}
  export NODE_OPTIONS=${NODE_OPTIONS:---max-old-space-size=1512}
  APP_VERSION=0.1.12 T3CODE_WEB_SOURCEMAP=0 pnpm --filter @t3tools/web build
)

client="$source_root/apps/web/dist"
install -m 644 "$patch_dir/T3-LICENSE.txt" "$client/t3-code-license.txt"
mkdir -p -- "$(dirname -- "$target")"
mv -T -- "$client" "$target"
echo "$target"
