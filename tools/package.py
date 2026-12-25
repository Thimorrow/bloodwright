"""Bundle only source and measurements, without browser builds or local logs."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]
files = [*root.glob('*.blood')]
files.extend(root / path for path in ('pw', 'run.sh', '.gitignore', 'README.md', 'PORT.md'))
for folder in ('bench', 'client', 'evidence', 'examples', 'runner', 'tools'):
    for path in (root / folder).rglob('*'):
        if 'node_modules' in path.parts or path.is_symlink() or not path.is_file():
            continue
        if path.suffix in {'.blood', '.py', '.md', '.sh', '.json', '.ts', '.js', '.mjs', '.html'} or path.name in {
            'PLAYWRIGHT-LICENSE', 'PLAYWRIGHT-NOTICE', '.gitignore'
        }:
            files.append(path)
with ZipFile(root / 'playwright-blood.zip', 'w', compression=ZIP_DEFLATED) as archive:
    for path in sorted(files):
        archive.write(path, Path('playwright-blood') / path.relative_to(root))
