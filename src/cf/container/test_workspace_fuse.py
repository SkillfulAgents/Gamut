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
from unittest.mock import Mock, patch

Workspace = runpy.run_path(str(Path(__file__).with_name('workspace-fuse.py')))['Workspace']


@unittest.skipUnless(sys.platform == 'linux', 'OverlayFS uses Linux extended attributes')
class DirectoryDeltaTest(unittest.TestCase):
    def test_unrelated_save_does_not_list_a_merged_parent(self):
        changes = runpy.run_path(str(Path(__file__).with_name('workspace-delta.py')))['changes']
        with tempfile.TemporaryDirectory() as root:
            lower, upper, merged = (Path(root) / layer for layer in ('lower', 'upper', 'merged'))
            (upper / 'large').mkdir(parents=True)
            os.setxattr(upper / 'large', 'user.gamut.origin', b'/large')
            (upper / 'large' / 'added').write_text('new')
            lstat = os.lstat

            def overlay_stat(path):
                if Path(path) == merged / 'large':
                    return Mock(st_nlink=1)
                return lstat(path)

            with patch('os.lstat', overlay_stat), patch('os.listdir', wraps=os.listdir) as listings:
                self.assertEqual(dict(changes(upper, lower, merged))['large/added'], 'leaf')
                (upper / 'other').write_text('unrelated')
                self.assertEqual(dict(changes(upper, lower, merged))['other'], 'leaf')
                listings.assert_not_called()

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

    def test_keeps_a_read_file_and_reads_a_packed_one_without_the_store(self):
        listing = {'folders': [], 'objects': [{'key': 'notes.md', 'size': 5}, {'key': 'plan.md', 'size': 4},
                                               {'key': 'stale.md', 'size': 9}, {'key': 'video.mp4', 'size': 2 * 1024 ** 2}]}
        with tempfile.TemporaryDirectory() as kept:
            fs = Workspace('http://workspace.internal', kept)
            os.makedirs(kept + '/warm')
            Path(kept, 'warm', 'plan.md').write_bytes(b'plan')
            # A packed file of another size than the store's is not the store's file.
            Path(kept, 'warm', 'stale.md').write_bytes(b'old')
            fs.request = Mock(side_effect=[listing, b'notes', b'new stale', b'vi'])
            self.assertEqual(fs.read('/notes.md', 3, 2, None), b'tes')
            self.assertEqual(fs.read('/notes.md', 5, 0, None), b'notes')
            self.assertEqual(fs.read('/plan.md', 4, 0, None), b'plan')
            self.assertEqual(fs.read('/stale.md', 9, 0, None), b'new stale')
            self.assertEqual(fs.read('/video.mp4', 2, 0, None), b'vi')
            self.assertEqual([call.args for call in fs.request.call_args_list],
                             [('/list?folder=',), ('/files/notes.md', 5, 0), ('/files/stale.md', 9, 0), ('/files/video.mp4', 2, 0)])
            self.assertEqual(sorted(os.listdir(kept + '/read')), ['notes.md', 'plan.md', 'stale.md'])
            self.assertEqual(os.listdir(kept + '/part'), [])

    def test_full_cache_serves_fetched_bytes_and_releases_space(self):
        with tempfile.TemporaryDirectory() as kept:
            fs = Workspace('http://workspace.internal', kept)
            listing = {'folders': [], 'objects': [{'key': 'notes', 'size': 5}]}
            fs.request = Mock(side_effect=[listing, b'notes', b'notes'])
            with patch('os.replace', side_effect=OSError(errno.ENOSPC, 'disk full')):
                self.assertEqual(fs.read('/notes', 3, 1, None), b'ote')
            self.assertEqual(fs.kept_bytes, 0)
            self.assertEqual(os.listdir(kept + '/part'), [])
            self.assertEqual(fs.read('/notes', 5, 0, None), b'notes')
            self.assertEqual(fs.kept_bytes, 5)
            self.assertEqual(Path(kept, 'read', 'notes').read_bytes(), b'notes')

    def test_lookup_does_not_follow_directory_cursors(self):
        first = {'folders': [], 'objects': [{'key': 'first', 'size': 1}], 'cursor': 'next'}
        later = {'kind': 'file', 'mode': 0o644, 'size': 9}
        self.fs.request = Mock(side_effect=[first, later, OSError(errno.ENOENT, 'missing')])
        self.assertEqual(self.fs.getattr('/first')['st_size'], 1)
        self.assertEqual(self.fs.getattr('/last')['st_size'], 9)
        with self.assertRaises(OSError) as error:
            self.fs.getattr('/missing')
        self.assertEqual(error.exception.errno, errno.ENOENT)
        self.assertEqual([call.args[0] for call in self.fs.request.call_args_list],
                         ['/list?folder=', '/stat?path=last', '/stat?path=missing'])

    def test_readdir_caches_later_pages_and_keeps_files_over_folders(self):
        first = {'folders': [], 'objects': [{'key': 'notes', 'size': 3}], 'cursor': 'next'}
        last = {'folders': ['notes/'], 'objects': [{'key': 'report', 'size': 9}]}
        self.fs.request = Mock(side_effect=[first, last])
        for _ in range(2):
            self.assertEqual(self.fs.readdir('/', None), ['.', '..', 'notes', 'report'])
        self.assertEqual(self.fs.getattr('/notes')['st_size'], 3)
        self.assertEqual(self.fs.getattr('/report')['st_size'], 9)
        with self.assertRaises(OSError) as error:
            self.fs.getattr('/missing')
        self.assertEqual(error.exception.errno, errno.ENOENT)
        self.assertEqual([call.args[0] for call in self.fs.request.call_args_list],
                         ['/list?folder=', '/list?folder=&cursor=next'])

    def test_readdir_does_not_cache_oversized_listings(self):
        files = [{'key': f'file-{i:04}', 'size': 1} for i in range(4097)]
        pages = [{'folders': [], 'objects': files[i:i + 1000], 'cursor': str(i + 1000)}
                 for i in range(0, len(files), 1000)]
        pages[-1]['cursor'] = None
        self.fs.request = Mock(side_effect=[*pages, {'kind': 'file', 'size': 1, 'mode': 0o644}])
        self.assertEqual(len(self.fs.readdir('/', None)), 4099)
        self.assertEqual(self.fs.getattr('/file-4096')['st_size'], 1)
        self.fs.request.assert_called_with('/stat?path=file-4096')

    def test_readdir_retries_a_failed_page_without_returning_partial_names(self):
        first = {'folders': ['notes/'], 'objects': [], 'cursor': 'next'}
        last = {'folders': ['notes/'], 'objects': [{'key': 'report', 'size': 9}]}
        self.fs.request = Mock(side_effect=[first, OSError(errno.EIO, 'read failed'), last])
        with self.assertRaises(OSError):
            self.fs.readdir('/', None)
        self.assertEqual(self.fs.readdir('/', None), ['.', '..', 'notes', 'report'])
        self.assertEqual(self.fs.request.call_count, 3)

    def test_directory_prefix_needs_only_one_permission_lookup(self):
        self.fs.request = Mock(side_effect=[{'folders': ['private/'], 'objects': []},
                                            {'kind': 'dir', 'mode': 0o700, 'size': 0}])
        self.assertIn('private', self.fs.readdir('/', None))
        self.assertEqual(self.fs.getattr('/private')['st_mode'], stat.S_IFDIR | 0o700)
        self.assertEqual(self.fs.getattr('/private')['st_mode'], stat.S_IFDIR | 0o700)
        self.fs.request.assert_called_with('/stat?path=private')
        self.assertEqual(self.fs.request.call_count, 2)

    def test_large_directory_does_not_hide_later_entries(self):
        page = {'folders': [], 'objects': [{'key': f'file-{i}', 'size': 1} for i in range(1000)],
                'cursor': 'more'}
        self.fs.request = Mock(side_effect=[page, {'kind': 'file', 'size': 1, 'mode': 0o644}])
        self.assertEqual(self.fs.getattr('/file-4096')['st_size'], 1)
        self.fs.request.assert_called_with('/stat?path=file-4096')


if __name__ == '__main__':
    unittest.main()
