import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from gap_reference import verify_reference

SPEC = 'page/a.spec.ts'


class ReferenceTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name) / 'playwright'
        self.tests = self.root / 'tests'
        (self.tests / 'page').mkdir(parents=True)
        for name in (SPEC, 'page/b.spec.ts', 'page/[x].spec.ts'):
            (self.tests / name).write_text('original\n')
        (self.tests / 'link.spec.ts').symlink_to(SPEC)
        (self.root / 'outside.ts').write_text('outside\n')
        self.git('init', '-q')
        self.git('add', '.')
        self.commit()
        self.revision = self.git('rev-parse', 'HEAD').strip()

    def git(self, *args):
        env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1')
        return subprocess.run(['git', '-C', str(self.root), *args], env=env, check=True,
                              capture_output=True, text=True).stdout

    def commit(self):
        self.git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
                 'commit', '-qm', 'x', '--allow-empty')

    def verify(self, *paths, revision=None, root=None):
        return verify_reference(root or self.root, revision or self.revision, list(paths or [SPEC]))

    def rejects(self, message, *paths, **options):
        with self.assertRaisesRegex(ValueError, message):
            self.verify(*paths, **options)

    def test_clean_specs_pass_despite_unselected_changes(self):
        (self.tests / 'page/b.spec.ts').write_text('changed\n')
        self.assertIsNone(self.verify(SPEC, SPEC, 'page/[x].spec.ts'))

    def test_revision_must_be_full_and_checked_out(self):
        self.rejects('full SHA', revision=self.revision[:12])
        self.rejects('full SHA', revision='HEAD')
        self.commit()
        self.rejects('expected')

    def test_root_must_be_the_checkout(self):
        self.rejects('checkout root', root=self.tests)
        self.rejects('failed', root=self.root / 'missing')

    def test_symlink_checkout_breaks_fixture_resolution(self):
        link = self.root / 'linked'
        link.symlink_to(self.root, target_is_directory=True)
        self.rejects('symlink', root=link)

    def test_unsafe_paths(self):
        for path in ('', '.', '..', '../outside.ts', 'page/../' + SPEC, './' + SPEC,
                     'page//a.spec.ts', str(self.tests / SPEC), 'page\\a.spec.ts', 'a\0b'):
            with self.subTest(path=path):
                self.rejects('unsafe', path)
        with self.assertRaisesRegex(ValueError, 'no reference specs'):
            verify_reference(self.root, self.revision, [])

    def test_only_tracked_regular_files(self):
        (self.tests / 'new.spec.ts').write_text('new\n')
        for path in ('new.spec.ts', 'missing.spec.ts', 'link.spec.ts', 'page', 'page/*.spec.ts'):
            with self.subTest(path=path):
                self.rejects('not tracked regular', SPEC, path)

    def test_worktree_and_staged_changes(self):
        spec = self.tests / SPEC
        spec.write_text('modified\n')
        self.rejects('changed')
        self.git('add', '.')
        self.rejects('changed')
        spec.write_text('original\n')  # Staged change remains.
        self.rejects('changed')
        self.git('reset', '-q')
        self.verify()
        spec.unlink()
        self.rejects('changed')
        spec.symlink_to('b.spec.ts')
        self.rejects('changed')

    def test_symlinked_parent(self):
        (self.tests / 'page').rename(self.root / 'moved')
        (self.tests / 'page').symlink_to('../moved')
        self.rejects('changed')

    def test_hidden_changes(self):
        (self.tests / SPEC).write_text('modified\n')
        for flag in ('assume-unchanged', 'skip-worktree'):
            with self.subTest(flag=flag):
                self.git('update-index', '--' + flag, 'tests/' + SPEC)
                self.rejects('hidden')
                self.git('update-index', '--no-' + flag, 'tests/' + SPEC)


if __name__ == '__main__':
    unittest.main()
