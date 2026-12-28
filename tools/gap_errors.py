"""Stable, readable grouping keys for Blood runner diagnostics."""
import re


def fingerprint(error: str) -> str:
    text = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', error)
    text = re.sub(r'\b(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:\.\d+)?Z?\b', '<time>', text)
    text = re.sub(r'\b\d+(?:\.\d+)?\s*ms\b', '<ms>', text)
    text = re.sub(r'((?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|://[\w.-]+):)\d+', r'\1<port>', text)
    text = re.sub(r'(?:/private)?/(?:var/tmp|tmp|var/folders/[^/]+/[^/]+/T)/[^/\s\x27":]+(?=/)', '<tmp>', text)
    text = re.sub(r'(?<!\S)[^\s()]+\.spec\.[cm]?[jt]sx?(?::\d+){0,2}', '<spec>', text)
    text = re.split(r'(?m)^\s*(?:at |Require stack:|Call log:)', text, 1)[0]
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if not lines:
        return 'no diagnostic'

    start = next((i for i, line in enumerate(lines) if re.match(r'\w*Error(?: \[\w+\])?:', line)), 0)
    head = lines[start]
    # MCP wraps the actionable tool name in a generic multi-line response.
    tool = re.search(r'(?m)^Unsupported MCP tool: ([\w.-]+)', text)
    if tool:
        return 'MCP tool: ' + tool[1][:140]
    if head.endswith('### Error') and len(lines) > start + 1:
        head = lines[start + 1]
    for pattern, kind in [
        (r"""Cannot find (?:module|package) ['"]([^'"]+)['"]""", 'module'),
        (r"""(?i)unknown (?:fixture|parameter) ['"]?([\w$.-]+)""", 'fixture'),
        (r'(?<!\S)(\S+) is not a function', 'method'),
        (r"""Cannot read properties of (undefined|null) \(reading ['"]([^'"]+)['"]\)""", 'member'),
    ]:
        match = re.search(pattern, head)
        if match:
            return (kind + ': ' + '.'.join(match.groups()))[:160]

    # Preserve short assertion values, including counts and HTTP status codes.
    if 'expect(' in head or 'AssertionError' in head or head in ('Error:', 'Error'):
        head = ' '.join(lines[start:start + 4])
    return ' '.join(head.split())[:160] or 'no diagnostic'
