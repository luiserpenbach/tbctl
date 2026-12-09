from tbctl.version import code_version, read_version


def test_release_file_wins(tmp_path):
    (tmp_path / "RELEASE").write_text("abc1234\nbuilt by ci\n")
    assert read_version(tmp_path) == "abc1234"


def test_no_release_no_git(tmp_path):
    # tmp_path is not a git checkout (and has no RELEASE file)
    assert read_version(tmp_path) in ("unknown",) or len(read_version(tmp_path)) == 7


def test_code_version_is_a_short_string():
    v = code_version()
    assert v and len(v) <= 40
