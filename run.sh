#!/bin/sh
set -eu
cd "$(dirname "$0")"
. ./tools/engines.sh
: "${CHROMIUM:?Set CHROMIUM to the path to chrome-headless-shell}"
export CHROMIUM
case "${1:-demo}" in
    demo) blood run ;;
    fast) BLOOD_FAST_FRAMES=1 blood run ;;
    check)
        blood check
        blood lint
        export BLOOD_NO_VERDICT_CACHE=1
        for mode in 0 1; do
            echo "BLOOD_FAST_FRAMES=$mode"
            BLOOD_FAST_FRAMES=$mode blood test
            BLOOD_FAST_FRAMES=$mode blood run
        done ;;
    series)
        blood build --release -o form-test
        python3 bench/series.py ;;
    bench|in-place)
        blood build --release -o form-test
        python3 bench/measure.py "$1" ;;
    *) echo "Usage: ./run.sh [demo|fast|check|bench|in-place|series]" >&2; exit 2 ;;
esac
