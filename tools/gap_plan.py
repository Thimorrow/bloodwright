"""Partition decoded gap reports without loading any specs."""

import re


def plan(gaps: dict, evidence: dict, shards: int = 1) -> list[list[str]]:
    """Assign largest candidates first. Missing or zero case counts weigh one."""
    if type(shards) is not int or shards < 1:
        raise ValueError('shards must be a positive integer')

    files = evidence.get('files', {})
    weights = {}
    for group in gaps['suites']:
        suite = group['suite']
        if suite not in ('library', 'mcp', 'playwright-test'):
            continue
        for path in group['candidates']:
            if not isinstance(path, str) or not re.fullmatch(
                rf'{suite}/(?:[\w-][\w.-]*/)*[\w-][\w.-]*\.spec\.ts', path, re.ASCII
            ):
                raise ValueError(f'invalid candidate for {suite}: {path!r}')
            cases = files.get(path, {}).get('cases', 1)
            if type(cases) is not int or cases < 0:
                raise ValueError(f'invalid case count for {path}')
            weights[path] = max(1, cases)

    batches = [[] for _ in range(shards)]
    loads = [0] * shards
    for path in sorted(weights, key=lambda p: (-weights[p], p)):
        index = min(range(shards), key=loads.__getitem__)
        batches[index].append(path)
        loads[index] += weights[path]
    return batches
