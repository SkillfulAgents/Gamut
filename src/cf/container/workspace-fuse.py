import errno
import functools
import http.client
import json
import os
import stat
import sys
import tempfile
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


# A file up to this size is fetched whole on its first read and kept on the local disk.
KEPT_FILE_MAX = 1024 ** 2
# The local disk keeps at most this many bytes of the files read. Past it a read fetches only its own bytes.
KEPT_MAX = 1024 ** 3


class Workspace(Operations):
    use_ns = True

    # `kept` holds three folders: `read`, the files read since the mount, which the container packs
    # when it stops; `warm`, the files of the last container's pack; `part`, files being fetched.
    def __init__(self, store, kept=None):
        self.host = urllib.parse.urlsplit(store).netloc
        self.directory_locks = [threading.Lock() for _ in range(32)]
        self.kept = kept
        self.kept_bytes = 0
        self.kept_lock = threading.Lock()
        if kept:
            os.makedirs(kept + '/part', exist_ok=True)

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
        children, cursor = self.directory(folder)
        if children.get(name) is not None:
            return children[name]
        if not cursor and name not in children:
            raise FuseOSError(errno.ENOENT)
        # A prefix lacks permissions, and a miss on page one may still exist later.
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
        total = self.entry(path)['size']
        length = min(size, total - offset)
        if length <= 0:
            return b''
        if self.kept and total <= KEPT_FILE_MAX:
            try:
                data = self.local(path, total, length, offset)
                if data is not None:
                    return data
            except FuseOSError:
                raise
            except OSError:
                # Local storage is optional. The store can still serve the requested range.
                pass
        return self.request('/files' + urllib.parse.quote(path), length, offset)

    def local(self, path, size, length, offset):
        local = self.kept + '/read' + path
        if os.path.exists(local):
            with open(local, 'rb') as file:
                return os.pread(file.fileno(), length, offset)
        with self.kept_lock:
            if self.kept_bytes + size > KEPT_MAX:
                return None
            self.kept_bytes += size
        kept = False
        try:
            os.makedirs(os.path.dirname(local), exist_ok=True)
            try:
                packed = os.lstat(self.kept + '/warm' + path)
                if stat.S_ISREG(packed.st_mode) and packed.st_size == size:
                    os.link(self.kept + '/warm' + path, local)
                    kept = True
                    with open(local, 'rb') as file:
                        return os.pread(file.fileno(), length, offset)
            except FileNotFoundError:
                pass
            data = self.request('/files' + urllib.parse.quote(path), size, 0)
            try:
                self.cache(local, data)
                kept = True
            except OSError:
                # The bytes are already here, even if the disk filled during the write.
                pass
            return data[offset:offset + length]
        finally:
            if not kept:
                with self.kept_lock:
                    self.kept_bytes -= size

    def cache(self, local, data):
        handle, partial = tempfile.mkstemp(dir=self.kept + '/part')
        try:
            with os.fdopen(handle, 'wb') as file:
                file.write(data)
            os.replace(partial, local)
        except OSError:
            os.unlink(partial)
            raise

    def directory(self, path):
        # lru_cache alone can issue duplicate reads on simultaneous misses.
        with self.directory_locks[hash(path) % len(self.directory_locks)]:
            return self.cached_directory(path)

    @functools.lru_cache(maxsize=64)
    def cached_directory(self, path):
        return list(self.directory_page(path))

    def directory_page(self, path, cursor=None):
        folder = path[1:] + '/' if path != '/' else ''
        query = {'folder': folder}
        if cursor:
            query['cursor'] = cursor
        page = self.request('/list?' + urllib.parse.urlencode(query))
        children = {child_name(folder, key): None for key in page['folders'] if key != folder}
        for obj in page['objects']:
            if obj['key'] == folder:
                continue
            name = child_name(folder, obj['key'])
            if children.get(name) is None or not obj['key'].endswith('/'):
                children[name] = listed_entry(obj)
        return children, page.get('cursor')

    def readdir(self, path, fh):
        cached = self.directory(path)
        children, cursor = cached
        if not cursor:
            return ['.', '..', *sorted(children)]
        names = set(children)
        complete = children.copy()
        for _ in range(4096):
            if not cursor:
                # Publish entries and cursor together only after every page succeeded.
                if len(names) <= 4096:
                    cached[:] = complete, None
                return ['.', '..', *sorted(names)]
            page, cursor = self.directory_page(path, cursor)
            names.update(page)
            if len(names) <= 4096:
                for name, item in page.items():
                    if complete.get(name) is None or (item is not None and item['kind'] != 'dir'):
                        complete[name] = item
        raise FuseOSError(errno.EOVERFLOW)

    def listxattr(self, path):
        return ['user.gamut.origin'] if self.entry(path)['kind'] == 'dir' else []

    def getxattr(self, path, name, position=0):
        if name == 'user.gamut.origin' and self.entry(path)['kind'] == 'dir':
            return os.fsencode(path)
        raise FuseOSError(errno.ENODATA)


if __name__ == '__main__':
    FUSE(Workspace(sys.argv[1], sys.argv[3]), sys.argv[2], foreground=True, ro=True, allow_other=True,
         default_permissions=True, kernel_cache=True, attr_timeout=3600, entry_timeout=3600)
