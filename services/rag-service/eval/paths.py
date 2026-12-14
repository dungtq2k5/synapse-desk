"""The path arguments of the eval CLIs, confined.

The evals are run by agents as well as people, so a path argument is input:
each is resolved (symlinks included) and refused, with an error naming it,
unless it is where it may be. Used as argparse `type=`, so a refused path
stops the run before anything is read or written.

    parser.add_argument("--out", type=inside_working_directory, required=True)
"""

from __future__ import annotations

import argparse
import os
from pathlib import Path

#: Where a hwmon sensor lives once its `/sys/class/...` symlinks are resolved.
SYSFS_ROOT = "/sys"


def inside_working_directory(value: str) -> Path:
    """The path, resolved, when it is the working directory or under it."""
    base = os.path.realpath(os.getcwd())
    path = os.path.realpath(value)
    # The separator matters: without it `/work-other` would pass for `/work`.
    if path != base and not path.startswith(base + os.sep):
        raise argparse.ArgumentTypeError(
            f"{value} is outside the working directory {base}"
        )
    return Path(path)


def sysfs_file(value: str) -> Path:
    """A sensor to read, resolved, when it lies under /sys."""
    path = os.path.realpath(value)
    if not path.startswith(SYSFS_ROOT + os.sep):
        raise argparse.ArgumentTypeError(f"{value} is not under {SYSFS_ROOT}")
    return Path(path)
