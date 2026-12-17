"""Release provenance and distribution contents."""

import json
import os

import pytest

from tests.git_helpers import init_test_repo


def _sealed_locomo_dir(tmp_path, verdicts):
    """A judged LoCoMo result directory with a real, current-schema seal."""
    from benchmarks.common import judging, publish

    result_dir = tmp_path / "locomo-rel"
    result_dir.mkdir()
    (result_dir / "results_a.jsonl").write_text(
        "".join(json.dumps({"qa_idx": i, "answer": "x"}) + "\n" for i in range(len(verdicts)))
    )
    (result_dir / "manifest.json").write_text('{"samples": [0]}\n')
    judged = "".join(
        json.dumps({"qa_idx": i, "category": 1, "J": v, "gold": "g", "answer": "x"}) + "\n"
        for i, v in enumerate(verdicts)
    )
    publish.publish(
        result_dir,
        judged=judged,
        score={"overall": {"accuracy": sum(verdicts) / len(verdicts)}},
        manifest=lambda s: judging.write_manifest(
            result_dir,
            model="gpt-4.1-mini",
            source=judging.read_snapshot([result_dir / "results_a.jsonl"]),
            judged=result_dir / "judged.jsonl",
            protocol=__import__("benchmarks.reproduce.sealed", fromlist=["PROTOCOLS"]).PROTOCOLS[
                "locomo"
            ],
            run=result_dir / "manifest.json",
            score=result_dir / "score.json",
            sealed=None if os.name == "nt" else s,
        ),
    )
    return result_dir


def test_a_release_cannot_be_packaged_over_a_tampered_verdict_file(tmp_path):
    """Swapping opposite verdicts preserves both accuracy and row count."""
    from benchmarks.reproduce import sealed

    result_dir = _sealed_locomo_dir(tmp_path, [1.0, 0.0, 1.0, 0.0])
    judged_path = result_dir / "judged.jsonl"
    clean = sealed.verified_records("locomo", judged_path)
    assert [row["J"] for row in clean] == [1.0, 0.0, 1.0, 0.0]

    rows = [json.loads(line) for line in judged_path.read_text().splitlines()]
    rows[1]["J"], rows[2]["J"] = 1.0, 0.0
    judged_path.write_text("".join(json.dumps(r) + "\n" for r in rows))
    with pytest.raises(SystemExit, match="judged_sha"):
        sealed.verified_records("locomo", judged_path)

    (result_dir / "judge_manifest.json").unlink()
    with pytest.raises(SystemExit, match="no judge manifest"):
        sealed.verified_records("locomo", judged_path)


def test_a_release_records_who_judged_it(tmp_path):
    """The published score has to name the judge behind its verdicts."""
    from benchmarks.reproduce import sealed

    result_dir = _sealed_locomo_dir(tmp_path, [1.0, 1.0])
    binding = sealed.seal(result_dir)
    assert binding["judge_model"] == "gpt-4.1-mini"
    assert binding["schema"] == 4
    assert binding["judged_sha"] and binding["score_sha"] and binding["run_manifest_sha"]


def test_a_stored_working_diff_can_actually_be_applied(tmp_path):
    """Git needs a final newline to apply a saved patch."""
    import subprocess

    from benchmarks.common import manifest

    repo = tmp_path / "repo"
    repo.mkdir()
    run = lambda *a: subprocess.run(a, cwd=repo, capture_output=True, text=True)  # noqa: E731
    run("git", "init", "-q", ".")
    run("git", "config", "user.email", "t@t")
    run("git", "config", "user.name", "t")
    (repo / "f.txt").write_text("one\n")
    run("git", "add", "-A")
    run("git", "commit", "-qm", "base")
    (repo / "f.txt").write_text("two\n")

    monkey = subprocess.run(
        ["git", "diff", "HEAD"], cwd=repo, capture_output=True, text=True
    ).stdout
    run("git", "checkout", "--", "f.txt")
    stripped = tmp_path / "stripped.patch"
    stripped.write_text(monkey.strip())
    assert run("git", "apply", "--check", str(stripped)).returncode != 0, (
        "a stripped diff must be the thing that fails, or this test proves nothing"
    )

    stored = tmp_path / "stored.patch"
    stored.write_text(monkey.strip() + "\n")  # the shape manifest.write() stores
    check = subprocess.run(
        ["git", "apply", "--check", str(stored)], cwd=repo, capture_output=True, text=True
    )
    assert check.returncode == 0, check.stderr
    assert manifest.working_diff() in ("", manifest.working_diff().rstrip("\n") + "\n")


def _profile_stub():
    class _P:
        __name__ = "stub"
        POSTPROC_RULES = "premise"

    return _P()


def test_a_release_is_bound_to_the_corpus_the_run_declared(tmp_path, monkeypatch):
    """Swapping a codebook can preserve its file name and the corpus size."""
    from benchmarks.common import manifest
    from benchmarks.reproduce import sealed

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    (result_dir / "manifest.json").write_text(json.dumps({"corpus_sha": "1" * 16}))
    monkeypatch.setattr(manifest, "corpus_digest", lambda paths: "1" * 16)
    assert sealed.require_same_corpus("locomo", result_dir) == "1" * 16

    monkeypatch.setattr(manifest, "corpus_digest", lambda paths: "2" * 16)
    with pytest.raises(RuntimeError, match="corpus on disk is"):
        sealed.require_same_corpus("locomo", result_dir)

    (result_dir / "manifest.json").write_text("{}")
    with pytest.raises(RuntimeError, match="declares no corpus_sha"):
        sealed.require_same_corpus("locomo", result_dir)


def test_the_manifest_records_the_tokenizer_and_the_plan_cache_contents(tmp_path):
    """The cache contents and tokenizer affect the selected evidence."""
    from benchmarks.common import manifest

    cache = tmp_path / "plans"
    cache.mkdir()
    (cache / "a.json").write_text('{"plan": 1}')
    before = manifest.plan_cache_digest(cache)
    assert before

    (cache / "b.json").write_text('{"plan": 2}')
    assert manifest.plan_cache_digest(cache) != before, "a written cache must be visible"

    described = manifest.describe(_profile_stub(), plan_cache_sha=before)
    assert described["tokenizer"] in ("o200k_base", "chars//4 (tiktoken unavailable)")
    assert described["plan_cache_sha"] == before
    assert "tokenizer" in manifest._IDENTITY and "plan_cache_sha" in manifest._IDENTITY


def test_a_release_names_the_commit_that_was_measured(tmp_path, monkeypatch):
    """Publication may follow measurement by several commits."""
    from benchmarks.reproduce import package

    repo = tmp_path / "repo"
    (repo / "src").mkdir(parents=True)

    git = init_test_repo(repo)
    (repo / "src" / "a.py").write_text("x = 1\n")
    git("add", "-A")
    git("commit", "-qm", "measured")
    measured = git("rev-parse", "HEAD").stdout.strip()
    monkeypatch.setattr(package, "REPO_ROOT", repo)

    def run_dir(name, commit, dirty=False):
        directory = tmp_path / name
        directory.mkdir()
        (directory / "manifest.json").write_text(json.dumps({"commit": commit, "dirty": dirty}))
        return directory / "judged.jsonl"

    manifest = {"benchmarks": {"locomo": {"result_path": "a"}, "longmemeval": {"result_path": "b"}}}
    paths = {"a": run_dir("a", measured), "b": run_dir("b", measured)}
    monkeypatch.setattr(package, "repository_path", lambda value: paths[value])
    assert package._released_commit(manifest) == measured

    # README and release metadata may change after measurement.
    (repo / "README.md").write_text("85.00\n")
    (repo / "benchmarks" / "reproduce").mkdir(parents=True)
    (repo / "benchmarks" / "reproduce" / "manifest.json").write_text('{"score": 0.85}')
    git("add", "-A")
    git("commit", "-qm", "docs: the measured score")
    assert package._released_commit(manifest) == measured

    (repo / "src" / "a.py").write_text("x = 2\n")
    git("add", "-A")
    git("commit", "-qm", "fix: something real")
    with pytest.raises(RuntimeError, match="measured file"):
        package._released_commit(manifest)

    (repo / "src" / "a.py").write_text("x = 1\n")
    (repo / "benchmarks" / "profile.py").write_text("TOKEN_CAP = 900\n")
    git("add", "-A")
    git("commit", "-qm", "tune: a different cap")
    with pytest.raises(RuntimeError, match="measured file"):
        package._released_commit(manifest)

    monkeypatch.setattr(package, "_current_commit", lambda: "d" * 40)
    with pytest.raises(RuntimeError, match="not an ancestor"):
        package._released_commit(manifest)

    (paths["b"].parent / "manifest.json").write_text(json.dumps({"commit": "e" * 40}))
    with pytest.raises(RuntimeError, match="different commits"):
        package._released_commit(manifest)

    (paths["b"].parent / "manifest.json").write_text(
        json.dumps({"commit": measured, "dirty": True, "diff_sha": "beef"})
    )
    with pytest.raises(RuntimeError, match="dirty tree"):
        package._released_commit(manifest)


def test_a_run_that_cannot_identify_its_tree_refuses_to_describe_itself(monkeypatch):
    import subprocess

    from benchmarks.common import manifest

    def unavailable(*args, **kwargs):
        raise FileNotFoundError("git")

    monkeypatch.setattr(subprocess, "run", unavailable)
    with pytest.raises(manifest.GitUnavailable, match="cannot record provenance"):
        manifest.describe(_profile_stub())


def test_a_release_names_the_models_that_were_actually_used(tmp_path):
    """Floating aliases and dated snapshots have distinct model identities."""
    from benchmarks.reproduce import package

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    (result_dir / "manifest.json").write_text(
        json.dumps({"model": "gpt-4.1-mini", "answer_model": "gpt-4.1-mini"})
    )
    (result_dir / "judge_manifest.json").write_text(json.dumps({"judge_model": "gpt-4.1-mini"}))

    honest = {"compile": "gpt-4.1-mini", "answer": "gpt-4.1-mini", "judge": "gpt-4.1-mini"}
    package._require_declared_models("locomo", result_dir, honest)

    for role in honest:
        with pytest.raises(RuntimeError, match="actually used"):
            package._require_declared_models(
                "locomo", result_dir, {**honest, role: "gpt-4.1-mini-2025-04-14"}
            )


def test_a_release_ships_the_plan_cache_the_run_actually_used(tmp_path):
    """A plan cache can change without a change of path."""
    from benchmarks.common import manifest as run_manifest
    from benchmarks.reproduce import package

    cache = tmp_path / "plans"
    cache.mkdir()
    (cache / "a.json").write_text('{"plan": 1}')
    result_dir = tmp_path / "run"
    result_dir.mkdir()

    def record(**fields):
        (result_dir / "manifest.json").write_text(json.dumps(fields))

    record(plan_cache=str(cache), plan_cache_sha=run_manifest.plan_cache_digest(cache))
    assert package._verified_plan_cache("locomo", result_dir) == cache

    (cache / "b.json").write_text('{"plan": 2}')
    with pytest.raises(RuntimeError, match="restore it"):
        package._verified_plan_cache("locomo", result_dir)

    record(plan_cache=str(tmp_path / "gone"), plan_cache_sha="x")
    with pytest.raises(RuntimeError, match="is gone"):
        package._verified_plan_cache("locomo", result_dir)

    record()
    with pytest.raises(RuntimeError, match="no plan cache"):
        package._verified_plan_cache("locomo", result_dir)


def test_a_release_refuses_a_distribution_built_from_another_tree(tmp_path, monkeypatch):
    """Only the two complete artifacts built from this exact tree are releasable."""
    import base64
    import hashlib
    import io
    import tarfile
    import zipfile

    from benchmarks.reproduce import package

    tree = tmp_path / "repo"
    (tree / "src" / "memoket_kite").mkdir(parents=True)
    source = tree / "src" / "memoket_kite" / "postproc.py"
    current = b"RULE = 'current'\n"
    source.write_bytes(current)
    readme = b"# KITE\n"
    license_text = b"unit-test license\n"
    (tree / "README.md").write_bytes(readme)
    (tree / "LICENSE").write_bytes(license_text)
    notice_text = b"KITE\nCopyright 2026 Memoket Inc.\n"
    (tree / "NOTICE").write_bytes(notice_text)
    (tree / "pyproject.toml").write_bytes(package._PYPROJECT_BYTES)
    monkeypatch.setattr(package, "REPO_ROOT", tree)

    project_urls = "".join(
        f"Project-URL: {label}, {url}\n" for label, url in package._PROJECT_URLS.items()
    )
    optional_metadata = "".join(
        f"Provides-Extra: {extra}\n" for extra in sorted(package._PROVIDES_EXTRA)
    ) + "".join(f"Requires-Dist: {requirement}\n" for requirement in sorted(package._REQUIRES_DIST))

    def metadata(body=readme, *, old_repository=False):
        payload = (
            "Metadata-Version: 2.4\n"
            f"Name: {package._DISTRIBUTION}\n"
            f"Version: {package._VERSION}\n"
            f"Summary: {package._DESCRIPTION}\n"
            f"License-Expression: {package._LICENSE_EXPRESSION}\n"
            f"Requires-Python: {package._REQUIRES_PYTHON}\n"
            f"{project_urls}{optional_metadata}\n"
        ).encode() + body
        if old_repository:
            payload = payload.replace(
                b"Repository, https://github.com/memoket/memoket-kite",
                b"Repository, https://github.com/old-owner/old-name",
            )
        return payload

    root = f"{package._PACKAGE}-{package._VERSION}"
    egg = f"{root}/src/memoket_kite.egg-info"
    dist_info = f"{root}.dist-info"
    egg_names = {
        "src/memoket_kite.egg-info/PKG-INFO",
        "src/memoket_kite.egg-info/SOURCES.txt",
        "src/memoket_kite.egg-info/dependency_links.txt",
        "src/memoket_kite.egg-info/requires.txt",
        "src/memoket_kite.egg-info/top_level.txt",
    }
    sources = {
        "LICENSE",
        "NOTICE",
        "README.md",
        "pyproject.toml",
        "src/memoket_kite/postproc.py",
        *egg_names,
    }

    def build(
        *,
        sdist_source=current,
        wheel_source=current,
        sdist_extra=None,
        wheel_extra=None,
        metadata_payload=None,
        record_overrides=None,
    ):
        package_info = metadata_payload or metadata()
        sdist_payloads = {
            f"{root}/LICENSE": license_text,
            f"{root}/NOTICE": notice_text,
            f"{root}/PKG-INFO": package_info,
            f"{root}/README.md": readme,
            f"{root}/pyproject.toml": package._PYPROJECT_BYTES,
            f"{root}/setup.cfg": b"[egg_info]\ntag_build = \ntag_date = 0\n\n",
            f"{root}/src/memoket_kite/postproc.py": sdist_source,
            f"{egg}/PKG-INFO": package_info,
            f"{egg}/SOURCES.txt": ("\n".join(sorted(sources)) + "\n").encode(),
            f"{egg}/dependency_links.txt": b"\n",
            f"{egg}/requires.txt": b"",
            f"{egg}/top_level.txt": b"memoket_kite\n",
            **(sdist_extra or {}),
        }
        sdist = tmp_path / f"{root}.tar.gz"
        with tarfile.open(sdist, "w:gz") as bundle:
            for name, payload in sdist_payloads.items():
                member = tarfile.TarInfo(name)
                member.size = len(payload)
                bundle.addfile(member, io.BytesIO(payload))

        wheel_payloads = {
            "memoket_kite/postproc.py": wheel_source,
            f"{dist_info}/licenses/LICENSE": license_text,
            f"{dist_info}/licenses/NOTICE": notice_text,
            f"{dist_info}/METADATA": package_info,
            f"{dist_info}/WHEEL": (
                b"Wheel-Version: 1.0\nGenerator: unit\nRoot-Is-Purelib: true\nTag: py3-none-any\n\n"
            ),
            f"{dist_info}/top_level.txt": b"memoket_kite\n",
            **(wheel_extra or {}),
        }
        record_name = f"{dist_info}/RECORD"
        record_rows = {
            name: (
                "sha256="
                + base64.urlsafe_b64encode(hashlib.sha256(payload).digest())
                .rstrip(b"=")
                .decode("ascii"),
                str(len(payload)),
            )
            for name, payload in wheel_payloads.items()
        }
        record_rows[record_name] = ("", "")
        record_rows.update(record_overrides or {})
        wheel_payloads[record_name] = "".join(
            f"{name},{digest},{size}\n" for name, (digest, size) in sorted(record_rows.items())
        ).encode()
        wheel = tmp_path / f"{root}-py3-none-any.whl"
        with zipfile.ZipFile(wheel, "w") as bundle:
            for name, payload in wheel_payloads.items():
                bundle.writestr(name, payload)
        return [sdist, wheel]

    package._require_fresh_distributions(build())
    with pytest.raises(RuntimeError, match="different tree"):
        package._require_fresh_distributions(build(sdist_source=b"RULE = 'stale'\n"))
    with pytest.raises(RuntimeError, match="different tree"):
        package._require_fresh_distributions(build(wheel_source=b"RULE = 'stale'\n"))

    pair = build()
    with pytest.raises(RuntimeError, match="exactly one wheel and one source"):
        package._require_fresh_distributions(pair[:1])
    extra_wheel = tmp_path / f"{root}-py3-none-other.whl"
    extra_wheel.write_bytes(b"not selected")
    with pytest.raises(RuntimeError, match="exactly one wheel and one source"):
        package._require_fresh_distributions([*pair, extra_wheel])
    extra_glob_match = tmp_path / f"{root}-private.bak"
    extra_glob_match.write_bytes(b"not a distribution")
    with pytest.raises(RuntimeError, match="exactly one wheel and one source"):
        package._require_fresh_distributions([*pair, extra_glob_match])

    with pytest.raises(RuntimeError, match="unexpected member"):
        package._require_fresh_distributions(
            build(wheel_extra={"kite/backdoor.py": b"EVIL = True\n"})
        )
    with pytest.raises(RuntimeError, match="unexpected member"):
        package._require_fresh_distributions(
            build(wheel_extra={"memoket_kite/private-corpus.txt": b"private\n"})
        )
    with pytest.raises(RuntimeError, match="unexpected member"):
        package._require_fresh_distributions(
            build(sdist_extra={f"{root}/private-corpus.txt": b"private\n"})
        )
    with pytest.raises(RuntimeError, match="Project-URL"):
        package._require_fresh_distributions(build(metadata_payload=metadata(old_repository=True)))
    with pytest.raises(RuntimeError, match="Name metadata"):
        package._require_fresh_distributions(
            build(
                metadata_payload=metadata().replace(
                    b"Name: memoket-kite", b"Name: old-distribution"
                )
            )
        )
    with pytest.raises(RuntimeError, match="stale README"):
        package._require_fresh_distributions(build(metadata_payload=metadata(b"# OLD\n")))
    with pytest.raises(RuntimeError, match="Provides-Extra"):
        package._require_fresh_distributions(
            build(
                metadata_payload=metadata().replace(
                    b"Provides-Extra: benchmark\n", b"Provides-Extra: stale\n"
                )
            )
        )
    with pytest.raises(RuntimeError, match="Requires-Dist"):
        package._require_fresh_distributions(
            build(
                metadata_payload=metadata().replace(
                    b"Requires-Dist: tiktoken>=0.7", b"Requires-Dist: tiktoken>=9"
                )
            )
        )
    wheel_member = "memoket_kite/postproc.py"
    with pytest.raises(RuntimeError, match="RECORD hash or size"):
        package._require_fresh_distributions(
            build(record_overrides={wheel_member: ("sha256=wrong", str(len(current)))})
        )
    correct_hash = "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(current).digest()).rstrip(
        b"="
    ).decode("ascii")
    with pytest.raises(RuntimeError, match="RECORD hash or size"):
        package._require_fresh_distributions(
            build(record_overrides={wheel_member: (correct_hash, str(len(current) + 1))})
        )
    with pytest.raises(RuntimeError, match="RECORD hash or size"):
        package._require_fresh_distributions(build(record_overrides={wheel_member: ("", "")}))
    with pytest.raises(RuntimeError, match="leave its own hash and size empty"):
        package._require_fresh_distributions(
            build(record_overrides={f"{dist_info}/RECORD": ("sha256=wrong", "1")})
        )
    for stale_name, stale_payload in (
        (f"{root}/README.md", b"# OLD\n"),
        (f"{root}/LICENSE", b"old license\n"),
        (f"{root}/pyproject.toml", b"[project]\nname='old'\n"),
    ):
        with pytest.raises(RuntimeError, match="stale generated content"):
            package._require_fresh_distributions(build(sdist_extra={stale_name: stale_payload}))
    with pytest.raises(RuntimeError, match="stale generated content"):
        package._require_fresh_distributions(
            build(wheel_extra={f"{dist_info}/licenses/LICENSE": b"old license\n"})
        )
