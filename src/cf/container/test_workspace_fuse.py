import errno
import os
import runpy
import shutil
import stat
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock

Workspace = runpy.run_path(str(Path(__file__).with_name('workspace-fuse.py')))['Workspace']


@unittest.skipUnless(sys.platform == 'linux', 'OverlayFS uses Linux extended attributes')
class DirectoryDeltaTest(unittest.TestCase):
    def test_copied_origin_does_not_hide_deleted_children(self):
        changes = runpy.run_path(str(Path(__file__).with_name('workspace-delta.py')))['changes']
        with tempfile.TemporaryDirectory() as root:
            lower, upper, merged = (Path(root) / layer for layer in ('lower', 'upper', 'merged'))
            original = lower / 'data'
            (original / 'archive').mkdir(parents=True)
            os.setxattr(original, 'user.gamut.origin', b'/data')
            (original / 'keep.csv').write_text('keep')
            (original / 'archive' / 'old.csv').write_text('old')
            shutil.copytree(original, upper / 'data')
            shutil.rmtree(upper / 'data' / 'archive')
            shutil.copytree(upper, merged)
            self.assertEqual(list(changes(upper, lower, merged)), [('data', 'tree')])
            (merged / 'data' / 'archive').mkdir()
            self.assertEqual(dict(changes(upper, lower, merged))['data'], 'parent')


class DirectoryCacheTest(unittest.TestCase):
    def setUp(self):
        self.fs = Workspace('http://workspace.internal')

    def test_parallel_misses_and_readdir_share_a_listing(self):
        self.fs.request = Mock(return_value={'folders': [], 'objects': [
            {'key': '.claude/settings.json', 'size': 3, 'customMetadata': {'mode': '600', 'mtime': '1234'}},
            {'key': '.claude/current', 'size': 0, 'customMetadata': {'link': 'settings.json'}},
        ]})

        def missing(number):
            with self.assertRaises(OSError) as failure:
                self.fs.getattr(f'/.claude/missing-{number}')
            self.assertEqual(failure.exception.errno, errno.ENOENT)

        with ThreadPoolExecutor(4) as pool:
            list(pool.map(missing, range(46)))
        self.assertEqual(self.fs.readdir('/.claude', None), ['.', '..', 'current', 'settings.json'])
        info = self.fs.getattr('/.claude/settings.json')
        self.assertEqual((info['st_mode'], info['st_mtime'], info['st_size']), (stat.S_IFREG | 0o600, 1234000000, 3))
        self.assertEqual(self.fs.readlink('/.claude/current'), 'settings.json')
        self.fs.request.assert_called_once_with('/list?folder=.claude%2F')
        self.fs.request.return_value = b'abc'
        self.assertEqual(self.fs.read('/.claude/settings.json', 3, 0, None), b'abc')
        self.fs.request.assert_called_with('/files/.claude/settings.json', 3, 0)

    def test_incomplete_listing_is_never_cached(self):
        page = {'folders': ['notes/'], 'objects': [], 'cursor': 'next'}
        self.fs.request = Mock(side_effect=[page, OSError(errno.EIO, 'read failed'), page,
                                            {'folders': [], 'objects': [{'key': 'notes', 'size': 9}]}])
        with self.assertRaises(OSError):
            self.fs.getattr('/notes')
        self.assertEqual(self.fs.getattr('/notes')['st_size'], 9)
        self.assertEqual(self.fs.readdir('/', None), ['.', '..', 'notes'])
        self.assertEqual(self.fs.request.call_count, 4)

    def test_directory_prefix_needs_only_one_permission_lookup(self):
        self.fs.request = Mock(side_effect=[{'folders': ['private/'], 'objects': []},
                                            {'kind': 'dir', 'mode': 0o700, 'size': 0}])
        self.assertIn('private', self.fs.readdir('/', None))
        self.assertEqual(self.fs.getattr('/private')['st_mode'], stat.S_IFDIR | 0o700)
        self.assertEqual(self.fs.getattr('/private')['st_mode'], stat.S_IFDIR | 0o700)
        self.fs.request.assert_called_with('/stat?path=private')
        self.assertEqual(self.fs.request.call_count, 2)

    def test_large_directory_does_not_hide_later_entries(self):
        page = {'folders': [], 'objects': [{'key': f'file-{i}', 'size': 1} for i in range(4097)]}
        self.fs.request = Mock(side_effect=[page, {'kind': 'file', 'size': 1, 'mode': 0o644}])
        self.assertEqual(self.fs.getattr('/file-4096')['st_size'], 1)
        self.fs.request.assert_called_with('/stat?path=file-4096')


if __name__ == '__main__':
    unittest.main()
