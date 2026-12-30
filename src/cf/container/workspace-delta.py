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


def hides_children(upper, lower, merged, path):
    # OverlayFS reports one link for a merged directory, not the upper directory's link count.
    if os.lstat(os.path.join(merged, path)).st_nlink == 1 and os.lstat(os.path.join(upper, path)).st_nlink != 1:
        return False
    # A copied directory can inherit the origin tag but hide lower entries without whiteouts.
    visible = set(os.listdir(os.path.join(upper, path)))
    visible.update(os.listdir(os.path.join(merged, path)))
    return any(name not in visible for name in os.listdir(os.path.join(lower, path)))


def changes(upper, lower, merged):
    pending = ['']
    while pending:
        folder = pending.pop()
        with os.scandir(os.path.join(upper, folder)) as entries:
            for item in entries:
                path = os.path.join(folder, item.name)
                mode = item.stat(follow_symlinks=False).st_mode
                if stat.S_ISDIR(mode):
                    if origin(item.path) == os.fsencode('/' + path) and not hides_children(upper, lower, merged, path):
                        pending.append(path)
                        yield path, 'parent'
                    else:
                        yield path, 'tree'
                elif stat.S_ISCHR(mode) and item.stat(follow_symlinks=False).st_rdev == 0:
                    yield path, 'removed'
                elif stat.S_ISREG(mode) or stat.S_ISLNK(mode):
                    yield path, 'leaf'


if __name__ == '__main__':
    for change in changes(*sys.argv[1:]):
        print(json.dumps(change))
