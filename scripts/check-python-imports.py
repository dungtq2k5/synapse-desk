#!/usr/bin/env python
"""Every third-party import of a Python service is declared in a requirements file.

The service's package must be satisfied by `requirements.txt` alone, the one
file its image installs; tests, scripts and evals may also draw on
`requirements-dev.txt`. It walks the AST, so imports inside functions count too.

Run from the service's directory, with its venv:
`.venv/bin/python ../../scripts/check-python-imports.py rag_service`
(chained into `npm run lint:py`).
"""

from __future__ import annotations

import ast
import importlib.util
import pathlib
import sys
from importlib.metadata import distributions

SERVICE_ROOT = pathlib.Path.cwd()

#: Modules that are ours beside the service's package, so no distribution owns them.
FIRST_PARTY = {"tests", "eval"}

#: Never scanned. `generated/` is protoc output, rewritten on every
#: `npm run proto:generate`, and its imports are the protobuf runtime's problem.
EXCLUDED_PARTS = {"generated", "__pycache__", ".venv"}

#: The file the service's Dockerfile installs, and the only one.
RUNTIME_REQUIREMENTS = "requirements.txt"

#: Checkers, stubs and test tools. Never in the image.
DEV_REQUIREMENTS = "requirements-dev.txt"

#: What a DEV tree may draw on: both files, because it runs on a machine where
#: both are installed.
DEV_AVAILABLE = (RUNTIME_REQUIREMENTS, DEV_REQUIREMENTS)

#: Source trees beside the package; a service without one has nothing to check.
DEV_TREES = ("tests", "scripts", "eval")


def normalize(name: str) -> str:
    """PEP 503 normalization: `Faster_Whisper` and `faster-whisper` are one package."""
    return name.lower().replace("_", "-").replace(".", "-")


def declared_in(*filenames: str) -> set[str]:
    """The distributions a requirements file pins."""
    names: set[str] = set()

    for filename in filenames:
        for raw in (SERVICE_ROOT / filename).read_text().splitlines():
            line = raw.split("#", 1)[0].strip()
            if not line:
                continue

            # `name==version`, `name>=version`, or a bare name. Splitting on the
            # first comparison character covers every form this repo uses, and
            # the repo pins exactly, so nothing exotic needs parsing.
            for separator in ("==", ">=", "<=", "~=", ">", "<", "["):
                if separator in line:
                    line = line.split(separator, 1)[0]
                    break

            # Extras (`python-dotenv[cli]`) install the same distribution.
            names.add(normalize(line.split("[", 1)[0].strip()))

    return names


def build_owner_index() -> dict[str, str]:
    """Every installed file mapped to the distribution that owns it.

    By file, not by top-level name: one top-level package (`google`) can belong
    to several distributions, and only the file tells them apart.
    """
    owner: dict[str, str] = {}

    for dist in distributions():
        name = dist.metadata["Name"]
        if not name:
            continue

        # `PackagePath.locate()` rather than joining onto `locate_file("")`:
        # that returns importlib's `SimplePath` protocol, which is not
        # `PathLike` and does not typecheck into `pathlib.Path`. `locate()` is
        # the API that exists for exactly this and hands back a real path.
        for relative in dist.files or []:
            owner[str(pathlib.Path(relative.locate()).resolve())] = name

    return owner


def imported_modules(tree: ast.AST) -> set[str]:
    """Every module this file imports, however deeply nested: an import inside
    a function counts.

    Relative imports are skipped: `from .x import y` names no distribution.
    """
    modules: set[str] = set()

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            modules.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
            # The DOTTED form only. `from google import genai` must be checked
            # as `google.genai`, never as bare `google`: `google` is a namespace
            # package with no `origin` of its own, so it resolves to nothing and
            # would report a false failure. `resolve` walks the path down from
            # the longest candidate, so `from redis import Redis` still falls
            # back to `redis` when `redis.Redis` is a class rather than a module.
            modules.update(f"{node.module}.{alias.name}" for alias in node.names)

    return modules


def resolve(module: str, owner: dict[str, str]) -> str | None:
    """The distribution owning `module`, or None if nothing does."""
    try:
        spec = importlib.util.find_spec(module)
    except (ImportError, AttributeError, ValueError):
        return None

    if spec is None or not spec.origin:
        return None

    return owner.get(str(pathlib.Path(spec.origin).resolve()))


def source_files(directory: str) -> list[pathlib.Path]:
    root = SERVICE_ROOT / directory
    if not root.exists():
        return []

    return [
        path
        for path in sorted(root.rglob("*.py"))
        if not EXCLUDED_PARTS & set(path.parts)
    ]


def main() -> int:  # NOSONAR
    if len(sys.argv) != 2 or not (SERVICE_ROOT / sys.argv[1]).is_dir():
        print(f"Name the service's package, a directory of {SERVICE_ROOT}.")
        return 2

    package = sys.argv[1]
    first_party = FIRST_PARTY | {package}
    scopes = [(package, (RUNTIME_REQUIREMENTS,))]
    scopes += [(tree, DEV_AVAILABLE) for tree in DEV_TREES]

    owner = build_owner_index()
    failures: list[str] = []
    checked = 0

    for directory, requirement_files in scopes:
        declared = declared_in(*requirement_files)

        for path in source_files(directory):
            try:
                tree = ast.parse(path.read_text(encoding="utf-8"))
            except SyntaxError as error:
                failures.append(f"{path}: could not parse ({error})")
                continue

            for module in sorted(imported_modules(tree)):
                top = module.split(".")[0]
                if top in sys.stdlib_module_names or top in first_party:
                    continue

                # Longest match first: `google.genai` before `google`, so the
                # namespace package resolves to the distribution that actually
                # owns the code being imported.
                parts = module.split(".")
                distribution = next(
                    (
                        found
                        for candidate in (
                            ".".join(parts[:length])
                            for length in range(len(parts), 0, -1)
                        )
                        if (found := resolve(candidate, owner))
                    ),
                    None,
                )

                checked += 1

                if distribution is None:
                    failures.append(
                        f"{path.relative_to(SERVICE_ROOT)}: `{module}` is imported "
                        "but no installed distribution owns it — it is missing "
                        "from the venv, or the name is wrong"
                    )
                elif normalize(distribution) not in declared:
                    failures.append(
                        f"{path.relative_to(SERVICE_ROOT)}: `{module}` comes from "
                        f"`{distribution}`, which is not declared in "
                        f"{' or '.join(requirement_files)}"
                    )

    if failures:
        print("Undeclared or unresolvable imports:\n")
        for failure in sorted(set(failures)):
            print(f"  {failure}")
        print(
            f"\n{len(set(failures))} problem(s). An import nothing declares is a "
            "package the Docker image will not contain."
        )
        return 1

    print(f"All {checked} third-party imports are declared.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
