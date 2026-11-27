"""Atomic writes of the page data files in the web data directory."""

import contextlib
import json
import os
import tempfile

from . import config


def write_json(name, doc, www_data=None):
    """Write `name` (e.g. ecosystem.json) atomically. Each writer gets its own temp
    file: the admin server renders from several threads and the hourly checker
    from its own process, and two writers sharing one temp name interleave into a
    torn file that then gets published."""
    www_data = www_data or config.www_data()
    os.makedirs(www_data, exist_ok=True)
    path = os.path.join(www_data, name)
    fd, tmp = tempfile.mkstemp(prefix=f".{name}.", suffix=".tmp", dir=www_data)
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(doc, f, separators=(",", ":"))
        os.chmod(tmp, 0o644)  # mkstemp makes it 0600; nginx serves these files
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
    return path
