"""Inspect declarations and source hints. Execution and historical evidence are opt-in."""
import argparse
from collections import Counter, defaultdict
import csv
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from gap_process import run_bounded
from gap_reference import verify_reference
from parity_matrix import ENGINES, SUITES
from suite_discovery import REFERENCE, ROOT
from upstream_inventory import inventory

STATUSES = ('passed', 'failed', 'timedOut', 'unexpectedPass', 'skipped', 'expectedFailure', 'unresolved')


def read_csv(path):
    with path.open(newline='', encoding='utf-8') as stream:
        return list(csv.DictReader(stream))


def history(folder, evidence):
    """Reject duplicate, truncated or contradictory file/case pairs."""
    if evidence['reference'] != REFERENCE:
        raise ValueError('Wrong reference in evidence')
    expected = evidence['files']
    table = read_csv(folder / 'Dateien.csv')
    cases = read_csv(folder / 'Tests.csv')
    counts, seen = defaultdict(Counter), set()
    for row in cases:
        key = row['file'], row['title']
        if key in seen or not row['title'] or row['file'] not in expected or row['status'] not in STATUSES:
            raise ValueError(f'Unexpected or duplicate case: {key}')
        seen.add(key)
        counts[row['file']][row['status']] += 1
    if len(table) != len(expected) or {r['file'] for r in table} != set(expected):
        raise ValueError('Missing or duplicate audit file')
    groups = defaultdict(list)
    for row in table:
        path = row['file']
        n = expected[path]['cases']
        c = counts[path]
        failed = c['failed'] + c['timedOut'] + c['unexpectedPass']
        status = ('incomplete' if c['unresolved'] else 'failed' if failed else
                  'passed' if c['passed'] else 'skipped')
        if (sum(c.values()) != n or int(row['catalog']) != n or row['status'] != status or
                any(int(row[k]) != c['timedOut' if k == 'timeout' else k]
                    for k in ('passed','failed','timeout','skipped','unexpectedPass','expectedFailure'))):
            raise ValueError(f'Inconsistent audit: {path}')
        if status == 'incomplete':
            groups[row['reason'] or 'unknown'].append((path,c['unresolved']))
    blockers = [{'reason':k,'files':dict(v),'cases':sum(n for _,n in v)} for k,v in groups.items()]
    return {'source':str(folder), 'files':table, 'counts':Counter(r['status'] for r in cases),
            'blockers':sorted(blockers,key=lambda r:-r['cases']),
            'failures':sorted([{'file':p,'cases':c['failed']+c['timedOut']+c['unexpectedPass']}
                               for p,c in counts.items() if c['failed']+c['timedOut']+c['unexpectedPass']],
                              key=lambda r:-r['cases'])}


def fingerprint():
    digest = hashlib.sha256()
    for folder in (Path('.'), Path('runner'), Path('api'), Path('client'), Path('tools')):
        for path in sorted(folder.glob('**/*' if folder.name in ('client','tools') else '*')):
            if ('node_modules' in path.parts or path.suffix not in ('.blood','.js','.mjs','.ts','.py')
                    or not path.is_file()):
                continue
            digest.update(str(path).encode() + b'\0' + hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def correlate(scan, items):
    members = {m['id']:m for m in scan['members']}
    reads = scan['optionReads']
    groups = defaultdict(set)
    for m in members.values():
        for option in m['options']:
            groups[option['field']].add(m['id'])
    scan['optionGroups'] = sorted([{'field':k,'members':sorted(v),'reads':len(reads.get(k,[]))}
                                   for k,v in groups.items()],key=lambda r:(-len(r['members']),r['field']))
    for key, entry in items.items():
        kind, name = key.split(':',1)
        if kind in ('protocol.command','api.method','api.property'):
            if name in members:
                entry['sameName'] = name
            if kind=='protocol.command':
                entry['nativeNameHints'] = [r['command'] for r in scan.get('native',[])
                                            if r['command'].split('.')[-1] == name.split('.')[-1]]
        if kind in ('protocol.event','api.event'):
            owner, _, event = name.rpartition('.')
            member = members.get(owner+'.on')
            if member:
                entry['eventLiteral'] = {side: bool(member[side] and event in member[side]['events'])
                                         for side in ('expected','actual')}
    for run in scan['live']:
        run['declaredAbsent'] = [k for k in run['absent'] if k in members]
        run['runtimeOnly'] = [k for k,m in members.items() if m['actual'] is None and
                              k.split('.',1)[1] in run['surfaces']['bloodwright'].get(k.split('.',1)[0],[])]
        for probe in run['probes']:
            key = probe['id'].split(':')[0]
            if key in members:
                members[key].setdefault('observations',[]).append({'engine':run['engine'], **probe})
    for pair in scan['pairs']:
        by_file = defaultdict(Counter)
        for row in pair['rows']:
            by_file[row['file']][row['comparison']] += 1
        for path, counts in by_file.items():
            items['spec:'+path].setdefault('paired',{})[pair['engine']] = counts


def priorities(scan):
    """Keep the units and quality of evidence distinct. Never add unlike counts."""
    findings = []
    observed = defaultdict(list)
    for run in scan['live']:
        for probe in run['probes']:
            if probe['status'] in ('difference','message-difference'):
                observed[probe['status'],probe['id']].append(run['engine'])
        for key in run['declaredAbsent']:
            observed['runtime-absent',key].append(run['engine'])
    for (kind,key), engines in observed.items():
        findings.append(dict(kind=kind, target=key, count=len(engines), unit='engines', engines=engines))
    for pair in scan['pairs']:
        for row in pair['rows']:
            if row['comparison']=='difference':
                findings.append(dict(kind='paired',target=row['file'],count=1,unit='case',
                                     engine=pair['engine'],title=row['title'],blocker=row['firstBlocker']))
    if scan['history']:
        for row in scan['history']['blockers']:
            findings.append(dict(kind='historical-load',target=row['reason'],count=row['cases'],
                                 unit='cases',files=list(row['files'])))
        for row in scan['history']['failures']:
            findings.append(dict(kind='historical-failure',target=row['file'],count=row['cases'],unit='cases'))
    for group in scan['optionGroups']:
        findings.append(dict(kind='option-hint',target=group['field'],count=len(group['members']),
                             unit='declarations',members=group['members']))
    for row in scan['members']:
        if 'missing-member' in row['issues']:
            findings.append(dict(kind='declaration',target=row['id'],count=len(row['specHints']),
                                 unit='candidate-files',files=row['specHints'],locations=row['implementationHints']))
    order = ['difference','paired','runtime-absent','message-difference','historical-load',
             'historical-failure','option-hint','declaration']
    return sorted(findings,key=lambda r:(order.index(r['kind']),-r['count'],r['target']))


def render(scan):
    rows = scan['members']
    missing = [r for r in rows if 'missing-member' in r['issues']]
    lines = ['# Bloodwright X-Ray', '', f"Quelle {scan['head']} · Fingerabdruck {scan['fingerprint']}",
             f"Playwright {REFERENCE}", '', '## Typvergleich', '',
             f"{len(rows)} Mitglieder aus TypeScript-Deklarationen. {len(missing)} fehlen in gleichnamigen Typen. "
             f"{len(scan['missingTypes'])} Typen oder Exporte ohne direkte Zuordnung.",
             'Signaturunterschiede und Quelltreffer sind Hinweise. Sie beweisen kein Laufzeitverhalten.', '']
    d = scan['devices']
    lines.append(f"Geräteprofile {d['total']} · fehlend {len(d['missing'])} · geändert {len(d['changed'])} · zusätzlich {len(d['extra'])}")
    if scan['changedDuringRun']:
        lines.append('**Achtung** Der Quellstand hat sich während des Laufs geändert.')
    for error in scan['errors']:
        lines.append('**Unvollständig** '+error)
    lines.extend(['','## Erste Prüfpunkte', ''])
    for row in scan['priorities'][:12]:
        lines.append(f"- {row['kind']} · {row['target']} · {row['count']} {row['unit']}")
    for run in scan['live']:
        lines.extend(['', '## Laufzeit '+run['engine'], '', run['executable'], ''])
        for p in run['probes']:
            detail = '' if p['status']=='match' else f" · Playwright {p['reference']} · Bloodwright {p['blood']}"
            lines.append(f"- {p['id']} · {p['status']}{detail}")
        lines.extend(['', 'Öffentliche Methodennamen ohne Laufzeittreffer auf den geprüften Objekten', '',
                      ', '.join(run['declaredAbsent']) or 'Keine', '',
                      'Zur Laufzeit vorhanden, ohne zugeordnete Deklaration', '', ', '.join(run['runtimeOnly']) or 'Keine'])
    for pair in scan['pairs']:
        lines.extend(['',f"## Originaltests {pair['suite']} · {pair['engine']}", '',
                      f"Playwright Exit {pair['playwrightExit']} · Bloodwright Exit {pair['bloodwrightExit']}",
                      str(pair['counts']), ''])
        lines.extend(f'- {n} × {reason}' for reason,n in pair['blockers'].items())
    if scan['history']:
        h = scan['history']
        lines.extend(['','## Historischer Import', '', h['source'], str(dict(h['counts'])), '',
                      'Ladeprobleme nach Zahl blockierter Fälle. Eine Behebung garantiert keinen Testpass.', ''])
        lines.extend(f"- {g['cases']} Fälle in {len(g['files'])} Dateien · {g['reason']}" for g in h['blockers'])
        lines.extend(['','Fehlgeschlagene Fälle einschließlich Zeitlimits nach Datei',''])
        lines.extend(f"- {g['cases']} · {g['file']}" for g in h['failures'])
    lines.extend(['','## Deklarationen nach Abweichung',''])
    for key,n in Counter(issue for row in rows for issue in row['issues']).most_common():
        lines.append(f'- {key} · {n}')
    lines.extend(['','## Mögliche Optionslücken', '', 'Zahl betroffener Deklarationen je Optionsname', ''])
    lines.extend(f"- {len(g['members'])} · {g['field']}" for g in scan['optionGroups'])
    lines.extend(['','## Fehlende Deklarationen in zugeordneten Typen',''])
    lines.extend(f"- {r['id']} · {r['expected']['source']} · {len(r['specHints'])} mögliche Testdateien" for r in missing)
    lines.extend(['','## Nicht zugeordnete Typen und Exporte','',', '.join(scan['missingTypes']),
                  '', '## Quellcode zur Prüfung', ''])
    lines.extend(f"- {w['site']} · {w.get('text',w.get('name'))}" for w in scan['warnings'])
    lines.extend(['','## Protokoll','',
                  f"{len(scan['native'])} lokale Befehlsnamen aus literalen Sende- und Empfangsstellen. "
                  'Das Playwright-Protokoll ist separat im JSON erfasst. Gleiche Namen sind kein Funktionsnachweis.'])
    return '\n'.join(lines)+'\n'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--audit', type=Path, help='Historical directory containing Dateien.csv and Tests.csv')
    parser.add_argument('--live', action='store_true', help='Build and compare offline probes on both implementations')
    parser.add_argument('--browser', choices=(*ENGINES,'all'), default='all')
    parser.add_argument('--paired', action='append', choices=(*SUITES,'all'), default=[],
                        help='Also run reviewed unchanged upstream files on both implementations')
    parser.add_argument('--out', type=Path, help='New directory, default .reference/xray-*')
    parser.add_argument('--json', action='store_true', help='Print full JSON instead of a short summary')
    args = parser.parse_args()
    data = json.loads(Path('evidence/test-files.json').read_text())
    if not (ROOT/'.git').is_dir():
        raise ValueError('Run ./pw inventory to prepare the pinned checkout')
    verify_reference(ROOT, REFERENCE, list(data['files']))
    if subprocess.check_output(['git','-C',ROOT,'status','--porcelain','--untracked-files=all']):
        raise ValueError('Expected clean pinned reference checkout')
    inv = inventory(ROOT,json.loads(Path('tools/status.json').read_text()))
    if set(data['files']) != {k[5:] for k in inv['items'] if k.startswith('spec:')}:
        raise ValueError('Test catalog mismatch')
    imported = history(args.audit,data) if args.audit else None
    if not Path('bench/node_modules/typescript/lib/typescript.js').is_file():
        raise ValueError('Missing TypeScript. Run ./pw install --reference')
    stamp = fingerprint()
    scan = json.loads(subprocess.check_output(['node','tools/xray/sources.mjs'],input=json.dumps(inv).encode()))
    scan.update(reference=REFERENCE, fingerprint=stamp, history=imported, inventory=inv, live=[], pairs=[], errors=[],
                head=subprocess.run(['git','rev-parse','HEAD'],text=True, capture_output=True).stdout.strip() or 'isolierte Kopie')
    if args.out:
        out = args.out.resolve()
        out.mkdir(parents=True,exist_ok=False)
    else:
        out = Path(tempfile.mkdtemp(prefix='xray-',dir='.reference')).resolve()
    suites = list(SUITES) if 'all' in args.paired else list(dict.fromkeys(args.paired))
    engines = ENGINES if args.browser=='all' else [args.browser]
    if 'events' in suites and 'chromium' not in engines:
        parser.error('events needs Chromium')
    if args.live or suites:
        if json.loads(Path('bench/node_modules/playwright-core/package.json').read_text())['version']!='1.66.1':
            raise ValueError('Expected Playwright 1.66.1')
        for var in ['BLOOD_AGENT','BLOOD_ENGINE','SERIES_MODE','BLOOD_DRIVER_MODE','BLOOD_FAST_FRAMES',
                    'BENCH_WARM','SCREENSHOT']:
            os.environ.pop(var,None)
        os.environ['BLOOD_NO_VERDICT_CACHE'] = '1'
        if run_bounded(['./pw','build'],240,out/'build.log'):
            scan['errors'].append('Build failed, see '+str(out/'build.log'))
            engines = []
    for engine in engines:
        if args.live:
            log = out / (engine+'.log')
            result = out / (engine+'.json')
            code = run_bounded(['node','tools/xray/live.mjs',engine,str(result)],90,log)
            if code or not result.is_file():
                scan['errors'].append(f'{engine} exit {code}, see {log}')
            else:
                run = json.loads(result.read_text())
                if any(p['status']=='invalid-reference' for p in run['probes']):
                    scan['errors'].append(f'{engine} invalid reference probe')
                scan['live'].append(run)
        for suite in suites:
            if suite=='events' and engine!='chromium':
                continue
            folder = out / (engine+'-'+suite)
            log = folder.with_suffix('.log')
            code = run_bounded([sys.executable,'tools/xray_pair.py',suite,engine,str(folder)],1300,log)
            if code or not (folder/'result.json').is_file():
                scan['errors'].append(f'{engine} {suite} exit {code}, see {log}')
                continue
            summary = json.loads((folder/'result.json').read_text())
            summary['rows'] = read_csv(folder/'matrix.csv')
            if summary['playwrightExit'] or summary['counts'].get('infra') or summary['counts'].get('reference-failure') or (
                    summary['bloodwrightExit'] and not summary['counts'].get('difference')):
                scan['errors'].append(f'{engine} {suite} incomplete or reference failed')
            scan['pairs'].append(summary)
    correlate(scan,inv['items'])
    scan['priorities'] = priorities(scan)
    scan['changedDuringRun'] = stamp != fingerprint()
    if scan['changedDuringRun']:
        scan['errors'].append('Source changed during scan')
    report = json.dumps(scan,ensure_ascii=False,indent=2)
    (out/'priorities.json').write_text(json.dumps(scan['priorities'],ensure_ascii=False,indent=2)+'\n')
    (out/'report.json').write_text(report+'\n')
    (out/'Bericht.md').write_text(render(scan))
    if args.json:
        print(report)
    else:
        print(f"{len(scan['members'])} Mitglieder, {len(scan['missingTypes'])} nicht zugeordnete Typen oder Exporte")
        print('Mögliche Optionslücken:', ', '.join(f"{r['field']} ({len(r['members'])})" for r in scan['optionGroups'][:8]))
        for run in scan['live']:
            print(run['engine'],dict(Counter(p['status'] for p in run['probes'])))
        for pair in scan['pairs']:
            print(pair['engine'],pair['suite'],pair['counts'])
        print(out/'Bericht.md',out/'priorities.json',out/'report.json',sep='\n')
        for error in scan['errors']:
            print(error,file=sys.stderr)
    return 1 if scan['errors'] else 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(f'xray: {error}')
