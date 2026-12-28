# Source from the project root. Respect explicit executable paths.
# Preserve caller values before defaulting so PLAYWRIGHT_BROWSERS_PATH is
# searched before the repo-local cache when PW_BROWSER_DIR is unset.
_bw_os=
_bw_arch=
if command -v uname >/dev/null 2>&1; then
    _bw_os=$(uname -s)
    _bw_arch=$(uname -m)
fi
_bw_pw_dir=${PW_BROWSER_DIR:-}
_bw_pw_path=${PLAYWRIGHT_BROWSERS_PATH:-}
if [ "$_bw_pw_path" = 0 ]; then _bw_pw_path=; fi
_bw_local="$PWD/.reference/browsers"
_bw_mac_cache=
_bw_xdg_cache=
if [ -n "${HOME:-}" ]; then
    _bw_mac_cache="$HOME/Library/Caches/ms-playwright"
fi
if [ -n "${XDG_CACHE_HOME:-}" ]; then
    _bw_xdg_cache="$XDG_CACHE_HOME/ms-playwright"
elif [ -n "${HOME:-}" ]; then
    _bw_xdg_cache="$HOME/.cache/ms-playwright"
fi

_bw_is_exec() {
    [ -f "$1" ] && [ -x "$1" ]
}

_bw_candidate_in_dir() {
    _dir=$1
    _kind=$2
    BW_FOUND=
    case "$_kind" in
        headless)
            if [ "$_bw_os" = Darwin ]; then
                case "$_bw_arch" in
                    arm64|aarch64) _plats="mac-arm64 mac-x64 linux-arm64 linux64" ;;
                    *) _plats="mac-x64 mac-arm64 linux64 linux-arm64" ;;
                esac
            else
                case "$_bw_arch" in
                    arm64|aarch64) _plats="linux-arm64 linux64 mac-arm64 mac-x64" ;;
                    *) _plats="linux64 linux-arm64 mac-arm64 mac-x64" ;;
                esac
            fi
            for _p in $_plats; do
                _exe="$_dir/chrome-headless-shell-$_p/chrome-headless-shell"
                if _bw_is_exec "$_exe"; then BW_FOUND=$_exe; return 0; fi
            done
            for _p in $_plats; do
                _exe="$_dir/chrome-$_p/headless_shell"
                if _bw_is_exec "$_exe"; then BW_FOUND=$_exe; return 0; fi
            done
            _exe="$_dir/chrome-linux/headless_shell"
            if _bw_is_exec "$_exe"; then BW_FOUND=$_exe; return 0; fi
            ;;
        full)
            if [ "$_bw_os" = Darwin ]; then
                case "$_bw_arch" in
                    arm64|aarch64) _mac_plats="mac-arm64 mac-x64"; _lin_plats="linux-arm64 linux64 linux" ;;
                    *) _mac_plats="mac-x64 mac-arm64"; _lin_plats="linux64 linux-arm64 linux" ;;
                esac
                for _p in $_mac_plats; do
                    _exe="$_dir/chrome-$_p/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
                    if _bw_is_exec "$_exe"; then BW_FOUND=$_exe; return 0; fi
                done
                for _p in $_lin_plats; do
                    _exe="$_dir/chrome-$_p/chrome"
                    if _bw_is_exec "$_exe"; then BW_FOUND=$_exe; return 0; fi
                done
            else
                case "$_bw_arch" in
                    arm64|aarch64) _mac_plats="mac-arm64 mac-x64"; _lin_plats="linux-arm64 linux64 linux" ;;
                    *) _mac_plats="mac-x64 mac-arm64"; _lin_plats="linux64 linux-arm64 linux" ;;
                esac
                for _p in $_lin_plats; do
                    _exe="$_dir/chrome-$_p/chrome"
                    if _bw_is_exec "$_exe"; then BW_FOUND=$_exe; return 0; fi
                done
                for _p in $_mac_plats; do
                    _exe="$_dir/chrome-$_p/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
                    if _bw_is_exec "$_exe"; then BW_FOUND=$_exe; return 0; fi
                done
            fi
            ;;
        firefox)
            if [ "$_bw_os" = Darwin ]; then
                for _exe in "$_dir/firefox/Nightly.app/Contents/MacOS/firefox" "$_dir/firefox/firefox"; do
                    if _bw_is_exec "$_exe"; then BW_FOUND=$_exe; return 0; fi
                done
            else
                for _exe in "$_dir/firefox/firefox" "$_dir/firefox/Nightly.app/Contents/MacOS/firefox"; do
                    if _bw_is_exec "$_exe"; then BW_FOUND=$_exe; return 0; fi
                done
            fi
            ;;
        webkit)
            _exe="$_dir/pw_run.sh"
            if _bw_is_exec "$_exe"; then BW_FOUND=$_exe; return 0; fi
            ;;
        ffmpeg)
            if [ "$_bw_os" = Darwin ]; then
                for _exe in "$_dir/ffmpeg-mac" "$_dir/ffmpeg-linux"; do
                    if _bw_is_exec "$_exe"; then BW_FOUND=$_exe; return 0; fi
                done
            else
                for _exe in "$_dir/ffmpeg-linux" "$_dir/ffmpeg-mac"; do
                    if _bw_is_exec "$_exe"; then BW_FOUND=$_exe; return 0; fi
                done
            fi
            ;;
    esac
    return 1
}

_bw_best_in_root() {
    _root=$1
    _prefix=$2
    _kind=$3
    BW_FOUND=
    [ -n "$_root" ] && [ -d "$_root" ] || return 1
    _best_rev=-1
    _best_exe=
    for _entry in "$_root/${_prefix}-"*; do
        [ -d "$_entry" ] || continue
        _base=${_entry##*/}
        _rev=${_base#"${_prefix}-"}
        case "$_rev" in
            ''|*[!0-9]*) continue ;;
        esac
        _rev_num=$_rev
        while [ "${_rev_num#0}" != "$_rev_num" ] && [ -n "${_rev_num#0}" ]; do
            _rev_num=${_rev_num#0}
        done
        if [ "$_rev_num" -gt "$_best_rev" ]; then
            if _bw_candidate_in_dir "$_entry" "$_kind"; then
                _best_rev=$_rev_num
                _best_exe=$BW_FOUND
            fi
        fi
    done
    if [ -n "$_best_exe" ]; then
        BW_FOUND=$_best_exe
        return 0
    fi
    return 1
}

_bw_find_browser() {
    _prefix=$1
    _pinned=$2
    _kind=$3
    BW_FOUND=
    if [ "$_bw_os" = Darwin ]; then
        _c1=$_bw_mac_cache
        _c2=$_bw_xdg_cache
    else
        _c1=$_bw_xdg_cache
        _c2=$_bw_mac_cache
    fi
    # Phase A: prefer the pinned revision across all roots first.
    for _idx in 1 2 3 4 5; do
        case "$_idx" in
            1) _root=$_bw_pw_dir ;;
            2) _root=$_bw_pw_path ;;
            3) _root=$_bw_local ;;
            4) _root=$_c1 ;;
            5) _root=$_c2 ;;
        esac
        [ -n "$_root" ] && [ -d "$_root/${_prefix}-${_pinned}" ] || continue
        if _bw_candidate_in_dir "$_root/${_prefix}-${_pinned}" "$_kind"; then
            return 0
        fi
    done
    # Phase B: fall back to the highest numeric revision in the first matching root.
    for _idx in 1 2 3 4 5; do
        case "$_idx" in
            1) _root=$_bw_pw_dir ;;
            2) _root=$_bw_pw_path ;;
            3) _root=$_bw_local ;;
            4) _root=$_c1 ;;
            5) _root=$_c2 ;;
        esac
        [ -n "$_root" ] && [ -d "$_root" ] || continue
        if _bw_best_in_root "$_root" "$_prefix" "$_kind"; then
            return 0
        fi
    done
    return 1
}

if [ -z "${CHROMIUM:-}" ]; then
    if _bw_find_browser chromium_headless_shell 1260 headless; then
        CHROMIUM=$BW_FOUND
    fi
fi
# The shell omits native windows and platform profile locks.
if [ -z "${BLOOD_CHROMIUM_FULL:-}" ]; then
    if _bw_find_browser chromium 1260 full; then
        BLOOD_CHROMIUM_FULL=$BW_FOUND
    fi
fi
# Fall back to full Chromium for headless launches when no headless shell is installed.
if [ -z "${CHROMIUM:-}" ] && [ -n "${BLOOD_CHROMIUM_FULL:-}" ]; then
    CHROMIUM=$BLOOD_CHROMIUM_FULL
fi
if [ -z "${FIREFOX:-}" ]; then
    if _bw_find_browser firefox 1589 firefox; then
        FIREFOX=$BW_FOUND
    fi
fi
if [ -z "${WEBKIT:-}" ]; then
    if _bw_find_browser webkit 2413 webkit; then
        WEBKIT=$BW_FOUND
    fi
fi
if [ -z "${BLOOD_FFMPEG:-}" ]; then
    if _bw_find_browser ffmpeg 1013 ffmpeg; then
        BLOOD_FFMPEG=$BW_FOUND
    fi
fi

: "${PW_BROWSER_DIR:=$PWD/.reference/browsers}"
export CHROMIUM FIREFOX WEBKIT
: "${CHROMIUM_HEADED:=${BLOOD_CHROMIUM_FULL:-}}"
if [ -n "${CHROMIUM_HEADED:-}" ]; then export CHROMIUM_HEADED; fi
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$PW_BROWSER_DIR}"
if [ -n "${BLOOD_FFMPEG:-}" ]; then export BLOOD_FFMPEG; fi
if [ -n "${BLOOD_CHROMIUM_FULL:-}" ]; then export BLOOD_CHROMIUM_FULL; fi

unset -f _bw_is_exec _bw_candidate_in_dir _bw_best_in_root _bw_find_browser
unset _bw_os _bw_arch _bw_pw_dir _bw_pw_path _bw_local _bw_mac_cache _bw_xdg_cache _c1 _c2 _idx _root _dir _kind _plats _mac_plats _lin_plats _p _exe _prefix _pinned _best_rev _best_exe _entry _base _rev _rev_num BW_FOUND
