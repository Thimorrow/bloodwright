#!/usr/bin/env python3
"""Inventar der Playwright-Quellen für den Vergleich mit Blood."""

import argparse
from collections import Counter
import json
from pathlib import Path
import re
import sys


HEADING = re.compile(r"^(?:# (class)|## (?:optional )?(?:async )?(method|property|event)): (\S+)")
SPEC = re.compile(r".+\.spec\.[cm]?[jt]sx?$")


def api_entries(path):
    # Language variants share a heading. Numbered overloads have distinct names.
    fence = None
    for line in path.read_text(encoding="utf-8").splitlines():
        if fence:
            if line.startswith(fence):
                fence = None
        elif line.startswith(("```", "~~~")):
            fence = line[:3]
        elif match := HEADING.match(line):
            cls, member, name = match.groups()
            yield f"api.{cls or member}:{name}"


def protocol_entries(path):
    # Playwright's YAML uses two spaces per level. Only direct children of
    # Interface -> commands/events are messages, never their parameters.
    owner = section = None
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        key = line.partition(":")[0].strip()
        indent = len(line) - len(line.lstrip())
        if indent == 0:
            owner, section = key, None
        elif indent == 2:
            section = key if key in ("commands", "events") else None
        elif indent == 4 and section:
            yield f"protocol.{section[:-1]}:{owner}.{key}"


def inventory(root, statuses):
    sources = {}
    suites = Counter()
    extensions = Counter()
    for pattern, entries in [
        ("docs/src/*api/class-*.md", api_entries),
        ("packages/protocol/spec/*.yml", protocol_entries),
    ]:
        for path in sorted(root.glob(pattern)):
            for key in entries(path):
                sources[key] = path.relative_to(root).as_posix()

    tests = root / "tests"
    for path in tests.rglob("*.spec.*"):
        relative = path.relative_to(tests)
        if "node_modules" in relative.parts or not SPEC.fullmatch(path.name) or not path.is_file():
            continue
        suites[relative.parts[0]] += 1
        extensions[path.suffix] += 1
        sources[f"spec:{relative.as_posix()}"] = path.relative_to(root).as_posix()

    kinds = Counter(key.split(":")[0] for key in sources)
    for kind in ("api.class", "protocol.command", "spec"):
        if not kinds[kind]:
            raise ValueError(f"Keine Einträge für {kind} in {root}")
    if not isinstance(statuses, dict) or not all(isinstance(s, str) and s.strip() for s in statuses.values()):
        raise ValueError("Statusdatei muss ein JSON-Objekt mit nicht leeren Zeichenketten sein")
    unknown = statuses.keys() - sources.keys()
    if unknown:
        raise ValueError("Unbekannte IDs: " + ", ".join(sorted(unknown)))

    items = {key: {"source": source, "status": statuses.get(key, "unverified")}
             for key, source in sources.items()}
    package = root / "package.json"
    return {
        "version": json.loads(package.read_text(encoding="utf-8")).get("version") if package.exists() else None,
        "counts": {
            "kinds": kinds,
            "suites": suites,
            "extensions": extensions,
            "statuses": Counter(item["status"] for item in items.values()),
        },
        "items": items,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path, help="Pfad zum Playwright-Checkout")
    parser.add_argument("--status", type=Path, help="JSON-Datei mit Status je ID")
    args = parser.parse_args()
    try:
        statuses = json.loads(args.status.read_text(encoding="utf-8")) if args.status else {}
        result = inventory(args.checkout, statuses)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    json.dump(result, sys.stdout, indent=2, sort_keys=True)
    print()


if __name__ == "__main__":
    main()
