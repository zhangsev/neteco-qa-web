#!/usr/bin/env sh
# 重新打包第三方库到 public/vendor/libs.js。部署时不需要执行，产物已随代码提交。
set -e
cd "$(dirname "$0")/.."
NODE_PATH="${VENDOR_NODE_PATH:-/opt/npm-tools/node_modules}"
ESBUILD="${ESBUILD:-$NODE_PATH/.bin/esbuild}"
NODE_PATH="$NODE_PATH" "$ESBUILD" scripts/vendor-entry.mjs --bundle --format=esm --minify --legal-comments=eof \
  --outfile=public/vendor/libs.js
echo "vendor ok: $(wc -c < public/vendor/libs.js) bytes"
