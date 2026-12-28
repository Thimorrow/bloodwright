import csv
import tempfile
import unittest
from pathlib import Path

from xray import REFERENCE, history, priorities, correlate


class XRayTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.data = {'reference':REFERENCE,'files':{'a':{'cases':2},'b':{'cases':1}}}
        with (self.root/'Dateien.csv').open('w',newline='') as stream:
            out = csv.writer(stream)
            out.writerow('file status catalog passed failed timeout skipped unexpectedPass expectedFailure reason'.split())
            out.writerow(['a','incomplete',2,0,0,0,0,0,0,'load'])
            out.writerow(['b','incomplete',1,0,0,0,0,0,0,'load'])

    def audit(self, lines):
        (self.root/'Tests.csv').write_text('file,title,status\n'+lines)
        return history(self.root,self.data)

    def test_group_load_blockers(self):
        result = self.audit('a,one,unresolved\na,two,unresolved\nb,one,unresolved\n')
        self.assertEqual(result['blockers'],[{'reason':'load','files':{'a':2,'b':1},'cases':3}])

    def test_incomplete_or_duplicate_data(self):
        for text in ['a,one,unresolved\n','a,one,unresolved\na,one,unresolved\nb,one,unresolved\n',
                     'a,one,passed\na,two,unresolved\nb,one,unresolved\n']:
            with self.subTest(text=text), self.assertRaises(ValueError):
                self.audit(text)

    def test_hints_do_not_become_passes(self):
        row = dict(id='Page.click',actual=None,issues=['missing-member'],specHints=['a'],
                   options=[],implementationHints=[])
        probe = dict(id='Page.click:signal',status='difference')
        scan = dict(members=[row],optionReads={},pairs=[],history=None,native=[{'command':'click'}],live=[
            dict(probes=[probe],absent=[],surfaces={'bloodwright':{'Page':['click']}},engine='webkit')])
        items = {'spec:a':{},'protocol.command:Page.click':{}}
        correlate(scan,items)
        self.assertEqual(items['spec:a'],{})
        self.assertEqual(items['protocol.command:Page.click'],{'sameName':'Page.click','nativeNameHints':['click']})
        self.assertEqual(scan['live'][0]['runtimeOnly'],['Page.click'])
        self.assertEqual([x['kind'] for x in priorities(scan)],['difference','declaration'])


    def test_paired_rows_keep_engines_separate(self):
        def pair(engine, verdict):
            return {'engine':engine,'rows':[dict(file='a',comparison=verdict,title='first',firstBlocker='')]}
        scan = dict(members=[],optionReads={},live=[],history=None,
                    pairs=[pair('chromium','matching-pass'),pair('webkit','difference')])
        items = {'spec:a':{}}
        correlate(scan,items)
        self.assertEqual(items['spec:a']['paired'],{'chromium':{'matching-pass':1},'webkit':{'difference':1}})
        tasks = priorities(scan)
        self.assertEqual(len(tasks),1)
        self.assertEqual(tasks[0]['engine'],'webkit')

    def test_unknown_status_rejected(self):
        with self.assertRaises(ValueError):
            self.audit('a,one,green\na,two,unresolved\nb,one,unresolved\n')


if __name__ == '__main__':
    unittest.main()
