# Termix Windows SSH startup

Termix reaches Windows through its SSH terminal plugin. This path is separate
from HAPI's Runner and native terminal process environment. Configure the
Windows SSH host independently of the WSL SSH host.

The portable PowerShell profile, PSReadLine runtime and SSH launcher are
maintained in [server-setup/windows/SSH.md](https://github.com/Sssssaltyfish/server-setup/blob/master/windows/SSH.md).
Prepare that environment for the Windows account used by SSH, and install
`Start-SshPowerShell.cmd` in its chosen script directory. The launcher selects
an unpackaged PowerShell and sets the real module paths before ConsoleHost
automatically imports PSReadLine. It can also use real nvm/Carapace directories
when Windows SSH cannot traverse their normal links.

## Host configuration

With a Windows host whose OpenSSH initial shell is `cmd.exe`, create a snippet
named `PowerShell 7 (Windows SSH)` containing:

```cmd
"%USERPROFILE%\scripts\Start-SshPowerShell.cmd"
```

Choose this snippet as that Windows host's startup snippet in the snippets
plugin settings (`snippets.startupSnippetId`). If the user's profile, scripts or
PowerShell installation use another location, adapt the private command using
the launcher's documented environment overrides. Use a separate host record
and startup selection for WSL.

This integration was verified with Termix 26.11.1, SSH terminal plugin 1.4.0,
snippets plugin 1.3.0 and PowerShell 7.7.0. The normal authenticated API in that
deployment creates a snippet using `POST /plugin-api/snippets/`, then assigns
its returned ID using `PUT /plugins/snippets/settings/host/<host-id>` with
`{"startupSnippetId": <snippet-id>}`. IDs are deployment-local. Prefer the UI
when maintaining one host; keep authentication and per-host state out of Git.

Reconnect the Windows terminal and verify the PowerShell version, `$PSHOME`,
`$PROFILE`, `Get-Module PSReadLine`, enabled bracketed paste and the actual tool
commands as described in the portable guide. The setting belongs to future
SSH connections; an existing shell will not reload it.

## Configuration persistence

Use the running application's settings/API for routine changes. This Termix
version owns an in-memory database and persists an encrypted file, so changing
that file while it is running can be overwritten by a later save. The existing
[backup procedure](../wsl/README.md) stops the service before snapshotting it and
restores its prior state. If offline maintenance is necessary, also use the
deployed version's own repository and encryption code; keep backups and keys in
the target deployment rather than this repository.

To revert the startup behavior, clear the Windows host's startup selection and
remove the snippet if no other host uses it. Reconnect that host. Do not restore
an old whole database after unrelated settings or sessions have changed.
