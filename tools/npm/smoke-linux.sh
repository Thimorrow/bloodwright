#!/bin/sh
set -eu
for arch in arm64 amd64; do
  docker run --rm --security-opt "seccomp=$PWD/.reference/playwright/utils/docker/seccomp_profile.json" --platform "linux/$arch" --user node -w /tmp \
    -v "$PWD/artifacts/bloodwright-0.1.3.tgz:/package.tgz:ro" \
    -v "$PWD/examples/guest.spec.ts:/guest.spec.ts:ro" \
    -v "$PWD/examples/fixture.html:/fixture.html:ro" \
    "bloodwright-build:$arch" sh -ec '
      node -p "process.platform + process.arch"
      mkdir project && cd project
      echo "{\"private\":true,\"type\":\"module\"}" > package.json
      npm install --ignore-scripts --no-fund --no-audit -D /package.tgz
      cp /guest.spec.ts /fixture.html .
      cli=node_modules/.bin/bloodwright
      "$cli" cli --version
      "$cli" test --list guest.spec.ts
      for bin in node_modules/bloodwright/native/linux-$(node -p process.arch)/*; do
        ldd "$bin"
        if ldd "$bin" | grep -q "not found"; then exit 1; fi
      done
      "$cli" install chromium
      "$cli" test guest.spec.ts
      echo "{\"id\":1,\"jsonrpc\":\"2.0\",\"method\":\"initialize\",\"params\":{}}" | "$cli" mcp chromium | grep serverInfo
    '
done
