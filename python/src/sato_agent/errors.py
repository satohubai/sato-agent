"""The kit's exit codes as exceptions.

``sato-agent`` ends with: 0 done, 1 did not finish, 2 typed wrong, 3 refused, 4 signed or paid and
the outcome is not known, 5 the owner must approve first. With ``--json`` it also says
``sato_agent.result``, which can be ``unknown`` with exit code 0 or 1. Every such run raises
:class:`Unconfirmed` here, so that "do not send it again" is one ``except`` clause.

An exception message holds the command's words and the kit's own error sentence. It never holds the
arguments, the environment, or anything the process printed outside its JSON document.
"""

from __future__ import annotations

from typing import Any


class KitError(Exception):
    """The kit did not finish (exit code 1), and the base class of every exception here.

    Attributes:
        payload: the parsed JSON document, or None when there was none to read.
        exit_code: the process's exit code, or None when no process ended normally.
    """

    def __init__(
        self,
        message: str,
        *,
        payload: dict[str, Any] | None = None,
        exit_code: int | None = None,
    ) -> None:
        super().__init__(message)
        self.payload = payload
        self.exit_code = exit_code

    @property
    def _head(self) -> dict[str, Any]:
        head = (self.payload or {}).get("sato_agent")
        return head if isinstance(head, dict) else {}

    @property
    def code(self) -> str | None:
        """``sato_agent.error.code``: the kit's short word for what went wrong."""
        error = self._head.get("error")
        return error.get("code") if isinstance(error, dict) else None

    @property
    def next(self) -> dict[str, Any] | None:
        """``sato_agent.next``: the one step the kit says comes next, and who takes it."""
        step = self._head.get("next")
        return step if isinstance(step, dict) else None


class UsageError(KitError):
    """Exit code 2: the command was typed wrong. Nothing ran."""


class Refused(KitError):
    """Exit code 3: what was asked for was not done.

    ``sato_agent.error`` says when a step before the refusal was signed.
    """

    @property
    def refused(self) -> list[dict[str, Any]]:
        """Every reason, as the kit listed them."""
        reasons = (self.payload or {}).get("refused")
        return reasons if isinstance(reasons, list) else []


class Unconfirmed(KitError):
    """Exit code 4, or any run whose result is ``unknown``. Do not send it again; look first."""


class NeedsOwner(KitError):
    """Exit code 5: the owner must approve this exact request first. It was not done."""


class CliTimeout(Unconfirmed):
    """The run was stopped at the time limit. What it did is not known.

    A read can be run again. After a command that can spend, look at ``history`` first.
    """


class BadOutput(Unconfirmed):
    """The process ended without a JSON document that could be read, so its outcome is not known."""


class NotStarted(KitError):
    """The kit could not be started. Nothing ran."""


_BY_EXIT_CODE: dict[int, type[KitError]] = {
    2: UsageError,
    3: Refused,
    4: Unconfirmed,
    5: NeedsOwner,
}

#: What an exit code means when there is no document to say it.
_NO_DOCUMENT = {2: "typed wrong; nothing ran", 3: "refused", 5: "the owner must approve first"}


def check(document: dict[str, Any] | None, exit_code: int, command: str) -> dict[str, Any]:
    """Returns the document of a run that was answered, and raises for every other ending."""
    head = document.get("sato_agent") if document else None
    if not isinstance(head, dict):
        if exit_code in _NO_DOCUMENT:
            raise _BY_EXIT_CODE[exit_code](
                f"sato-agent {command}: {_NO_DOCUMENT[exit_code]} (no JSON document)", exit_code=exit_code
            )
        raise BadOutput(
            f"sato-agent {command}: it ended with exit code {exit_code} and no JSON document that "
            "could be read, so what it did is not known",
            exit_code=exit_code,
        )
    result = head.get("result")
    if exit_code == 0 and head.get("ok") is True and result == "ok":
        return document  # type: ignore[return-value]

    # "unknown" comes first: whatever the exit code, it must not be sent again.
    if result == "unknown" or exit_code < 0:
        cls: type[KitError] = Unconfirmed
    else:
        cls = _BY_EXIT_CODE.get(exit_code, KitError)
    error = head.get("error")
    said = error.get("message") if isinstance(error, dict) else None
    raise cls(
        f"sato-agent {command}: {said or f'ended with exit code {exit_code} (result: {result})'}",
        payload=document,
        exit_code=exit_code,
    )
