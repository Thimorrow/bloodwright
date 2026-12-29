#!/usr/bin/env bash
# For a fresh InstaBox Windows x64 guest only. Git Bash bootstraps the compiler.
set -euo pipefail
cd "$HOME"
fetch() {
  curl -q --proto '=https' -fsSL --retry 2 --max-time 180 "$1" -o "$2"
  echo "$3  $2" | sha256sum --check -
}
fetch https://github.com/anomalyco/blood/releases/download/v0.0.26/blood-0.0.26-windows-x86_64.zip blood.zip 99ce754484151e748bb0a02d67c5e2889c25ba56f1b1a805a28bc4d96d3f3cbb
unzip -q blood.zip -d blood
fetch https://nodejs.org/dist/v25.9.0/node-v25.9.0-win-x64.zip node.zip 929552b8305effac843ba7b4270c437aefb702fc3fbd73fcd1bffd35d4ac284e
unzip -q node.zip
mv node-v25.9.0-win-x64 node
curl -q --proto '=https' -fsSL --retry 2 --max-time 120 https://aka.ms/vs/17/release/vs_buildtools.exe -o vs.exe
powershell.exe -NoProfile -Command 'if ((Get-AuthenticodeSignature .\vs.exe).Status -ne "Valid") { exit 1 }'
MSYS2_ARG_CONV_EXCL='*' ./vs.exe --quiet --wait --norestart --nocache --installPath 'C:\BuildTools' \
  --add Microsoft.VisualStudio.Component.VC.Tools.x86.x64 \
  --add Microsoft.VisualStudio.Component.Windows11SDK.26100 \
  --add Microsoft.VisualStudio.Component.VC.Llvm.Clang > vs.log 2>&1
