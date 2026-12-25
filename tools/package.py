"""Export the committed source, including license files, without local artifacts."""
from pathlib import Path
import subprocess
import tempfile
from zipfile import ZipFile

root = Path(__file__).resolve().parents[1]
output = root / 'playwright-blood.zip'
with tempfile.TemporaryDirectory(dir=root) as work:
    archive = Path(work) / output.name
    subprocess.run(
        ['git', 'archive', '--format=zip', '--prefix=playwright-blood/', '-o', str(archive), 'HEAD'],
        cwd=root,
        check=True,
    )
    with ZipFile(archive) as contents:
        for name in ('LICENSE', 'NOTICE', 'pw', 'AGENT-PROTOCOL.md'):
            contents.getinfo('playwright-blood/' + name)
        if contents.testzip():
            raise ValueError('Corrupt source archive')
    archive.replace(output)
print(output.name)
