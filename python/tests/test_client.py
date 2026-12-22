"""``SatoAgent`` against a fake ``sato-agent``. Nothing here starts the real kit."""

from __future__ import annotations

import sys

import pytest

from sato_agent import (
    BadOutput,
    KitError,
    NeedsOwner,
    NotStarted,
    Refused,
    SatoAgent,
    Unconfirmed,
    UsageError,
)

ERROR = {"code": "some_code", "message": "the kit's own sentence"}


def kit(fake, **options):
    return SatoAgent(cli=str(fake.path), **options)


def test_success_returns_the_document(fake):
    document = fake.answers({"spent_24h_usd": 0, "wallet": None})
    assert kit(fake).status() == document
    assert fake.seen()["argv"] == ["status", "--json"]


@pytest.mark.parametrize(
    ("exit_code", "result", "raised"),
    [
        (1, "error", KitError),
        (2, "usage_error", UsageError),
        (3, "refused", Refused),
        (4, "unknown", Unconfirmed),
        (5, "needs_approval", NeedsOwner),
    ],
)
def test_each_exit_code_raises_its_own_type_with_the_document(fake, exit_code, result, raised):
    step = {"by": "owner", "action": "read_message", "args": None, "message": "..."}
    document = fake.answers({"refused": [{"rule": "r"}]}, exit=exit_code, result=result, error=ERROR, next=step)
    with pytest.raises(KitError) as caught:
        kit(fake).status()
    error = caught.value
    assert type(error) is raised
    assert error.exit_code == exit_code
    assert error.payload == document
    assert error.code == "some_code"
    assert error.next == step
    assert str(error) == "sato-agent status: the kit's own sentence"
    if raised is Refused:
        assert error.refused == [{"rule": "r"}]


@pytest.mark.parametrize("exit_code", [0, 1, 3])
def test_a_result_of_unknown_is_unconfirmed_whatever_the_exit_code(fake, exit_code):
    fake.answers(exit=exit_code, result="unknown", error=ERROR)
    with pytest.raises(Unconfirmed):
        kit(fake).status()


def test_timeout_is_an_unconfirmed_outcome_and_names_no_argument(fake):
    import traceback

    from sato_agent import CliTimeout

    fake.says(sleep=5)
    with pytest.raises(CliTimeout) as caught:
        kit(fake).run("status", "--note=ARGUMENT-VALUE", timeout=1)
    assert isinstance(caught.value, Unconfirmed)
    assert "not known" in str(caught.value)
    shown = "".join(traceback.format_exception(caught.type, caught.value, caught.tb.tb_next))
    assert "ARGUMENT-VALUE" not in shown


@pytest.mark.parametrize("stdout", ["", "not json at all", "[1, 2]", '{"no": "head"}', '{"sato_agent": 1}'])
@pytest.mark.parametrize("exit_code", [0, 1, 137])
def test_no_readable_document_is_an_unknown_outcome_and_repeats_no_output(fake, stdout, exit_code):
    fake.says(stdout, exit=exit_code, stderr="something on stderr")
    with pytest.raises(BadOutput) as caught:
        kit(fake).status()
    assert isinstance(caught.value, Unconfirmed)
    assert caught.value.payload is None
    assert "not json" not in str(caught.value)
    assert "stderr" not in str(caught.value)


@pytest.mark.parametrize(("exit_code", "raised"), [(2, UsageError), (3, Refused), (5, NeedsOwner)])
def test_without_a_document_an_exit_code_that_means_not_done_keeps_its_type(fake, exit_code, raised):
    fake.says("plain words", exit=exit_code)
    with pytest.raises(raised) as caught:
        kit(fake).status()
    assert caught.value.payload is None


#: Text a shell would act on. Each command in it is harmless, and none of them is ever run.
ODD = [
    "a; echo one",
    "$(touch marker)",
    "`touch marker`",
    "x && echo y | cat > marker",
    "'single' \"double\" \\ back",
    "two\nlines",
    "*",
    "~",
    "$HOME",
    "--option",
    "ünïcode",
    "",
]


def test_arguments_with_shell_characters_pass_through_untouched(fake, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    fake.answers()
    kit(fake).run("recommend", "--", *ODD)
    assert fake.seen()["argv"] == ["recommend", "--json", "--", *ODD]
    assert not (tmp_path / "marker").exists()


def test_two_word_commands_and_options_keep_their_order(fake):
    fake.answers()
    kit(fake).research_token("--chain=base", "--", "0xabc")
    assert fake.seen()["argv"] == ["research", "token", "--json", "--chain=base", "--", "0xabc"]


@pytest.mark.parametrize("command", ["", "  ", "--", "-x", "status --x", "status;ls", "Status"])
def test_a_command_word_that_could_be_an_option_is_not_run(fake, command):
    with pytest.raises(ValueError):
        kit(fake).run(command)
    assert not (fake.folder / "seen.json").exists()


def test_arguments_must_be_strings(fake):
    with pytest.raises(TypeError):
        kit(fake).run("price", 5)  # type: ignore[arg-type]


def test_home_and_env_reach_the_kit_and_stdin_is_closed(fake, tmp_path):
    fake.answers()
    agent = kit(fake, home=tmp_path / "bot", env={"FAKE_EXTRA": "yes", "SATO_AGENT_HOME": "/elsewhere"})
    agent.status()
    seen = fake.seen()
    assert seen["home"] == str(tmp_path / "bot")
    assert seen["extra"] == "yes"
    assert seen["stdin"] == ""


def test_neither_repr_nor_an_error_message_shows_the_environment(fake):
    agent = kit(fake, env={"FAKE_EXTRA": "environment-value"})
    fake.answers(exit=1, result="error", error=ERROR)
    with pytest.raises(KitError) as caught:
        agent.status()
    assert "environment-value" not in repr(agent)
    assert "environment-value" not in str(caught.value)


def test_a_missing_program_says_that_nothing_ran(tmp_path):
    with pytest.raises(NotStarted, match="Nothing ran"):
        SatoAgent(cli=str(tmp_path / "nowhere")).status()


def test_cli_may_be_a_list(fake):
    fake.answers()
    SatoAgent(cli=[sys.executable, str(fake.path)]).address()
    assert fake.seen()["argv"] == ["address", "--json"]
