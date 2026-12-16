import errno
import json
import os
import stat
import sys


def origin(path):
    try:
        return os.getxattr(path, 'user.gamut.origin', follow_symlinks=False)
    except OSError as error:
        if error.errno != errno.ENODATA:
            raise
        return None


def changes(upper):
    pending = ['']
    while pending:
        folder = pending.pop()
        with os.scandir(os.path.join(upper, folder)) as entries:
            for item in entries:
                path = os.path.join(folder, item.name)
                mode = item.stat(follow_symlinks=False).st_mode
                if stat.S_ISDIR(mode):
                    # OverlayFS copies the original path xattr up with the folder, even on rename.
                    if origin(item.path) == os.fsencode('/' + path):
                        pending.append(path)
                        yield path, 'parent'
                    else:
                        yield path, 'tree'
                elif stat.S_ISCHR(mode) and item.stat(follow_symlinks=False).st_rdev == 0:
                    yield path, 'removed'
                elif stat.S_ISREG(mode) or stat.S_ISLNK(mode):
                    yield path, 'leaf'


if __name__ == '__main__':
    for change in changes(sys.argv[1]):
        print(json.dumps(change))
