"""The eval CLIs' path arguments stay where they may be."""

from __future__ import annotations

import argparse
import os
from pathlib import Path

import pytest

from eval.paths import inside_working_directory, sysfs_file


@pytest.fixture
def work(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    base = tmp_path / "work"
    base.mkdir()
    monkeypatch.chdir(base)
    return base


def test_a_path_under_the_working_directory_passes(work: Path) -> None:
    assert inside_working_directory("eval/results/out.json") == (
        work / "eval" / "results" / "out.json"
    )
    assert inside_working_directory(".") == work


@pytest.mark.parametrize(
    "value",
    [
        "../out.json",
        "/etc/passwd",
        # A sibling sharing the prefix: `/…/work-other` must not pass for `/…/work`.
        "../work-other/out.json",
    ],
)
def test_a_path_outside_the_working_directory_is_refused(
    work: Path, value: str
) -> None:
    with pytest.raises(
        argparse.ArgumentTypeError, match="outside the working directory"
    ):
        inside_working_directory(value)


def test_a_symlink_pointing_out_is_refused(work: Path, tmp_path: Path) -> None:
    (work / "results").symlink_to(tmp_path)

    with pytest.raises(argparse.ArgumentTypeError, match="results/out.json"):
        inside_working_directory("results/out.json")


def test_a_sensor_under_sys_passes_once_its_links_resolve() -> None:
    # `/sys/class/...` is a link into `/sys/devices/...`; both are under /sys.
    sensor = "/sys/class/net/lo"
    if not os.path.exists(sensor):
        pytest.skip("no /sys/class/net/lo on this host")
    assert str(sysfs_file(sensor)).startswith("/sys/")


def test_a_sensor_is_judged_by_where_its_link_lands(tmp_path: Path) -> None:
    # The path as given is outside /sys; the file it names is not.
    target = "/sys/class/net/lo"
    if not os.path.exists(target):
        pytest.skip("no /sys/class/net/lo on this host")
    link = tmp_path / "sensor"
    link.symlink_to(target)
    assert sysfs_file(str(link)) == Path(os.path.realpath(target))


@pytest.mark.parametrize("value", ["/etc/hostname", "/sysfoo/power1_average"])
def test_a_sensor_outside_sys_is_refused(value: str) -> None:
    with pytest.raises(argparse.ArgumentTypeError, match="is not under /sys"):
        sysfs_file(value)
