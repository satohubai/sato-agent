"""Sato Agent from Python: drives the installed ``sato-agent`` kit. It is not a port of it."""

from ._commands import COMMANDS
from .client import DEFAULT_TIMEOUT, SatoAgent
from .errors import (
    BadOutput,
    CliTimeout,
    KitError,
    NeedsOwner,
    NotStarted,
    Refused,
    Unconfirmed,
    UsageError,
)
from .mcp_client import SatoAgentMCP, server_params

__version__ = "0.1.0"

__all__ = [
    "COMMANDS",
    "DEFAULT_TIMEOUT",
    "BadOutput",
    "CliTimeout",
    "KitError",
    "NeedsOwner",
    "NotStarted",
    "Refused",
    "SatoAgent",
    "SatoAgentMCP",
    "Unconfirmed",
    "UsageError",
    "server_params",
]
