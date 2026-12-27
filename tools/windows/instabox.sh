#!/usr/bin/env bash
# Run from the CI controller. Never send local files or credentials to the guest.
set -euo pipefail
sha=${1:?Pass the full public commit SHA}
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
box="bloodwright-win-${GITHUB_RUN_ID:-$$}-${GITHUB_RUN_ATTEMPT:-1}"
instabox create --template windows --name "$box" --auto-suspend 15m
trap 'instabox rm --yes "$box"' EXIT
instabox exec "$box" --timeout 180 --stream -- "set -e; git init -q bw; cd bw; git -c core.autocrlf=false fetch -q --depth=1 https://github.com/Thimorrow/bloodwright.git $sha; git -c core.autocrlf=false checkout --detach $sha"
instabox exec "$box" --timeout 600 --stream -- 'cd bw && bash tools/windows/setup.sh'
instabox exec "$box" --timeout 600 --stream -- 'cd bw && MSYS2_ARG_CONV_EXCL="*" cmd.exe /c tools\\windows\\verify.cmd'
mkdir -p artifacts/native
instabox pull "$box" bw/artifacts/native/win32-x64/ artifacts/native/win32-x64
