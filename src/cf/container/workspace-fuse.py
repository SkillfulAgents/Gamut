import errno
import functools
import http.client
import json
import os
import stat
import sys
import threading
import urllib.parse

from fusepy import FUSE, FuseOSError, Operations


def child_name(folder, key):
    name = key.removeprefix(folder).removesuffix('/')
    if not key.startswith(folder) or not name or '/' in name or '\0' in name or name in ('.', '..'):
        raise FuseOSError(errno.EIO)
    return name


def listed_entry(obj):
    metadata = obj.get('customMetadata') or {}
    if 'link' in metadata:
        return {'kind': 'symlink', 'mode': 0o777, 'target': metadata['link'], 'size': 0}
    folder = obj['key'].endswith('/')
    mode = int(metadata.get('mode', '755' if folder else '644'), 8)
    return {'kind': 'dir' if folder else 'file', 'mode': mode, 'size': obj['size'],
            'mtimeMs': float(metadata.get('mtime', 0))}


class Workspace(Operations):
    use_ns = True

    def __init__(self, store):
        self.host = urllib.parse.urlsplit(store).netloc
        self.directory_locks = [threading.Lock() for _ in range(32)]

    def request(self, url, size=None, offset=0):
        conn = http.client.HTTPConnection(self.host, timeout=15)
        headers = {} if size is None else {'Range': f'bytes={offset}-{offset + size - 1}'}
        try:
            conn.request('GET', url, headers=headers)
            response = conn.getresponse()
            if response.status == 404 and size is None:
                raise FuseOSError(errno.ENOENT)
            if size is None and response.status == 200:
                return json.load(response)
            if size is not None and response.status == 206:
                data = response.read(size)
                if len(data) == size:
                    return data
        except FuseOSError:
            raise
        except (OSError, http.client.HTTPException, ValueError) as error:
            raise FuseOSError(errno.EIO) from error
        finally:
            conn.close()
        raise FuseOSError(errno.EIO)

    # The lower layer is immutable until the container exits.
    @functools.lru_cache(maxsize=16384)
    def entry(self, path):
        if path == '/':
            return {'kind': 'dir', 'mode': 0o755, 'size': 0}
        folder, name = os.path.split(path)
        children = self.directory(folder)
        if children is not None:
            if name not in children:
                raise FuseOSError(errno.ENOENT)
            if children[name] is not None:
                return children[name]
        # R2's delimited prefixes don't include directory permissions.
        return self.request('/stat?' + urllib.parse.urlencode({'path': path[1:]}))

    def getattr(self, path, fh=None):
        item = self.entry(path)
        kind = item['kind']
        mode = {'dir': stat.S_IFDIR, 'file': stat.S_IFREG, 'symlink': stat.S_IFLNK}[kind]
        size = len(os.fsencode(item['target'])) if kind == 'symlink' else item['size']
        timestamp = int(item.get('mtimeMs', 0) * 1_000_000)
        return dict(st_mode=mode | (item['mode'] & 0o777), st_uid=os.getuid(), st_gid=os.getgid(),
                    st_nlink=2 if kind == 'dir' else 1, st_size=size, st_mtime=timestamp,
                    st_ctime=timestamp, st_atime=timestamp, st_blocks=(size + 511) // 512)

    def readlink(self, path):
        return self.entry(path)['target']

    def read(self, path, size, offset, fh):
        length = min(size, self.entry(path)['size'] - offset)
        if length <= 0:
            return b''
        return self.request('/files' + urllib.parse.quote(path), length, offset)

    def directory(self, path):
        # lru_cache alone can issue duplicate reads on simultaneous misses.
        with self.directory_locks[hash(path) % len(self.directory_locks)]:
            return self.cached_directory(path)

    @functools.lru_cache(maxsize=64)
    def cached_directory(self, path):
        children = {}
        for name, item in self.list_children(path):
            # A saved leaf hides a folder at the same path, even on another page.
            if children.get(name) is None or (item is not None and item['kind'] != 'dir'):
                children[name] = item
            # Never infer absence from a partial listing. Use /stat for oversized directories.
            if len(children) > 4096:
                return None
        return children

    def list_children(self, path):
        folder = path[1:] + '/' if path != '/' else ''
        query = {'folder': folder}
        for _ in range(4096):
            page = self.request('/list?' + urllib.parse.urlencode(query))
            for key in page['folders']:
                if key != folder:
                    yield child_name(folder, key), None
            for obj in page['objects']:
                if obj['key'] != folder:
                    yield child_name(folder, obj['key']), listed_entry(obj)
            if not page.get('cursor'):
                return
            query['cursor'] = page['cursor']
        raise FuseOSError(errno.EOVERFLOW)

    def readdir(self, path, fh):
        children = self.directory(path)
        names = children if children is not None else {name for name, _ in self.list_children(path)}
        return ['.', '..', *sorted(names)]

    def listxattr(self, path):
        return ['user.gamut.origin'] if self.entry(path)['kind'] == 'dir' else []

    def getxattr(self, path, name, position=0):
        if name == 'user.gamut.origin' and self.entry(path)['kind'] == 'dir':
            return os.fsencode(path)
        raise FuseOSError(errno.ENODATA)


if __name__ == '__main__':
    FUSE(Workspace(sys.argv[1]), sys.argv[2], foreground=True, ro=True, allow_other=True,
         default_permissions=True, kernel_cache=True, attr_timeout=3600, entry_timeout=3600)
