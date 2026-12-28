# Source from the project root. Respect explicit executable paths.
: "${PW_BROWSER_DIR:=$PWD/.reference/browsers}"
for root in "$PW_BROWSER_DIR" "$HOME/Library/Caches/ms-playwright" "${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright"; do
    for platform in mac-arm64 mac-x64 linux64 linux-arm64; do
        exe="$root/chromium_headless_shell-1260/chrome-headless-shell-$platform/chrome-headless-shell"
        if [ -x "$exe" ]; then : "${CHROMIUM:=$exe}"; fi
    done
    # The shell omits native windows and platform profile locks.
    for platform in mac-arm64 mac-x64; do
        exe="$root/chromium-1260/chrome-$platform/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
        if [ -x "$exe" ]; then : "${BLOOD_CHROMIUM_FULL:=$exe}"; fi
    done
    for exe in "$root"/chromium-1260/chrome-linux64/chrome "$root"/chromium-1260/chrome-linux-arm64/chrome "$root"/chromium-1260/chrome-linux/chrome; do
        if [ -x "$exe" ]; then : "${BLOOD_CHROMIUM_FULL:=$exe}"; fi
    done
    for exe in "$root"/firefox-1589/firefox/Nightly.app/Contents/MacOS/firefox "$root"/firefox-1589/firefox/firefox; do
        if [ -x "$exe" ]; then : "${FIREFOX:=$exe}"; fi
    done
    exe="$root/webkit-2413/pw_run.sh"
    if [ -x "$exe" ]; then : "${WEBKIT:=$exe}"; fi
    for exe in "$root"/ffmpeg-1013/ffmpeg-mac "$root"/ffmpeg-1013/ffmpeg-linux; do
        if [ -x "$exe" ]; then : "${BLOOD_FFMPEG:=$exe}"; fi
    done
done
export CHROMIUM FIREFOX WEBKIT
: "${CHROMIUM_HEADED:=${BLOOD_CHROMIUM_FULL:-}}"
if [ -n "${CHROMIUM_HEADED:-}" ]; then export CHROMIUM_HEADED; fi
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$PW_BROWSER_DIR}"
if [ -n "${BLOOD_FFMPEG:-}" ]; then export BLOOD_FFMPEG; fi
if [ -n "${BLOOD_CHROMIUM_FULL:-}" ]; then export BLOOD_CHROMIUM_FULL; fi
