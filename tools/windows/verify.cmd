@echo off
setlocal
cd /d "%~dp0..\.."
call C:\BuildTools\VC\Auxiliary\Build\vcvars64.bat || exit /b 1
set "BLOOD_HOME=%USERPROFILE%\blood"
set "PATH=%BLOOD_HOME%\bin;%USERPROFILE%\node;C:\BuildTools\VC\Tools\Llvm\x64\bin;%PATH%"
set "BLOOD_NO_VERDICT_CACHE=1"
blood --version || exit /b 1
node --version || exit /b 1
call npm.cmd ci --prefix bench --ignore-scripts --no-audit --no-fund || exit /b 1
node bench\node_modules\typescript\bin\tsc -p examples || exit /b 1
for %%d in (. runner api) do (
  pushd %%d
  blood check || exit /b 1
  blood lint || exit /b 1
  popd
)
node tools\npm\build-windows.mjs || exit /b 1
node tools\npm\pack.mjs || exit /b 1
node tools\npm\smoke-windows.mjs || exit /b 1
node tools\windows\native-tests.mjs || exit /b 1
