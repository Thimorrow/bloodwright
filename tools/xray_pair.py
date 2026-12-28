"""Paired execution restricted to parity_matrix's reviewed fixtures."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

import parity_matrix as matrix
from parity_report import blood_rows, catalog_keys, compare, playwright_rows, unique


def run(suite, engine, out):
    matrix.check_pin()
    files = matrix.SUITES[suite]
    inventory = {'counts': {'suites': {}}, 'items': ['spec:' + f for f in files]}
    catalog = json.loads(subprocess.check_output(
        [sys.executable, 'tools/suite_discovery.py', '--titles'], input=json.dumps(inventory).encode()))
    wanted = catalog_keys(catalog, files, [engine])
    expected = json.loads(Path('evidence/test-files.json').read_text())
    if expected['reference'] != matrix.REFERENCE or any(
            catalog['results'][f]['tests'] != expected['files'][f]['cases'] for f in files):
        raise ValueError('Discovery differs from the pinned test counts')
    out.mkdir()
    ref, native = out / 'pw.json', out / 'bw.json'
    with tempfile.TemporaryDirectory(prefix='pw-xray-') as tmp:
        pw_exit = matrix.reference(Path(tmp), files, engine, 1, ref)
    bw_exit = matrix.native(files, engine, 1, native)
    pw = unique(playwright_rows(json.loads(ref.read_text())))
    bw = unique(blood_rows(json.loads(native.read_text())))
    summary = compare(out, bw, pw, wanted)
    summary.update(playwrightExit=pw_exit, bloodwrightExit=bw_exit, engine=engine, suite=suite)
    (out / 'result.json').write_text(json.dumps(summary))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('suite', choices=matrix.SUITES)
    parser.add_argument('engine', choices=matrix.ENGINES)
    parser.add_argument('out', type=Path)
    args = parser.parse_args()
    run(args.suite, args.engine, args.out.resolve())
