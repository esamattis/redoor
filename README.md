# Redoor

Web based file browser, editor, git viewer and terminal for multiple devices.

Here's the thing. Today I work on multiple different devices: Servers, laptops, phones etc. and I need to be able to manage files on all of those and move files between them. This is where Redoor comes in: It combines multiple devices behind a single interface. The devices can be accessed using direct SSH-connection or by starting a Redoor Agent process on the device which connects to the Redoor Server.

### Features

- File browser
- File editor with Git gutter and Vim-mode
- Search files by names or content
- Git history viewer
- Persistent terminal sessions
- Streaming resumable file transfers
  - Download/upload files
  - Transfers files directly between your devices
- SSH key management secured by Passkey PRF based vaults
- Stateless MCP support to allow your agents to access your devices
- Remote CLI
- Login via static credentials or OIDC (Pocket ID, Keycloak etc.)
- Easy deployment via a single static binary
- One click updates via the Web UI
- Automatic Systemd and Launchd config handling

### Documentation

- [Desktop app](docs/desktop.md)
- [Configuration](docs/config.md)
- [Keyboard shortcuts](docs/keybindings.md)
- [Remote CLI](docs/remote-cli.md)
- [MCP](docs/mcp.md)
- [Vault and encrypted files](docs/vault.md)
- [SSH relays](docs/relays.md)
- [Upgrade](docs/upgrade.md)
- [Deployment behind a reverse proxy](docs/deployment.md)
- [Docker Compose deployment](docs/docker.md)
- [launchd on macOS](docs/launchd.md)

### Architecture



```mermaid
graph TD
    Server["Web UI\n$ redoor server"]
    Server -->|ssh| LinuxServer["Linux Server 1\n$ redoor agent"]
    LinuxDesktop["Linux desktop\n$ redoor agent"] -->|http/ws| Server
    macOS["macOS\n$ redoor agent\n$ redoor relay"] -->|http/ws| Server
    macOS -->|"redoor ssh relay"| Server2["Firewalled Linux Server\n$ redoor agent"]
    Server --x|blocked| Server2
    Termux["Termux on Android\n$ redoor agent"] -->|http/ws| Server
```


## Install

For Linux, macOS, and Termux on Android.

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/esamattis/redoor/refs/heads/main/install.sh)"
```

This just puts the unified server/ui/agent/relay `redoor` binary in `~/.local/bin` (or `/usr/local/bin` as root). Or just manually download it from [releases](https://github.com/esamattis/redoor/releases).

Start with

```
$HOME/.local/bin/redoor server
```

and see `$HOME/.local/bin/redoor --help`

### Desktop app

For using Redoor on one computer there is an app for macOS (Apple Silicon) and Linux (x86_64 and arm64). It needs no configuration and no login, and can still manage your other devices over SSH. Download the `redoor-desktop-*` package from [releases](https://github.com/esamattis/redoor/releases) and see [docs/desktop.md](docs/desktop.md).

### Docker

Run the `linux/amd64` or `linux/arm64` container with one command:

```bash
docker run --rm --init --publish 127.0.0.1:7666:7666 ghcr.io/esamattis/redoor:latest
```

Open `http://127.0.0.1:7666` and log in with username `redoor` and password `redoor`.

Add the container itself or other machines with **Add device**.

These credentials are only for a local demo. See [Docker Compose deployment](docs/docker.md) for persistent storage and private credentials.


## Configuration

Server and agent can share the same TOML file. Put it in `~/.config/redoor/config.toml` (or `/etc/redoor/config.toml` as root).

Full reference for every option: [docs/config.md](docs/config.md).

### Server

```toml
[server]
# port = 7666
# bind = "0.0.0.0" # default 127.0.0.1
# cookie_secure = false # set true behind an HTTPS reverse proxy

# Web UI login: one entry per person, each with their own isolated workspace.
[[server.users]]
name = "admin"
password = "long-private-password"

# Serve HTTPS with a self-signed certificate created on the first start
# (or set cert = "..." and key = "..." to use your own).
# [server.tls]
# self_signed = true
```

Add local or SSH-backed devices from the Web UI after signing in. Each user gets their own agent registration token on the Server page for standalone agents.

Run it

```bash
# Start immediately
redoor server

# or install and enable it at startup on Linux (works without root too)
redoor server systemd install --start
```

### Agent

```toml
# Shared secret between the server and the agent
agent_token = "secret"

[agent]
server = "http://127.0.0.1:7666"
name = "macbook"
# Only accept this server; copy the value from the Web UI home page
# server_fingerprint = "SHA256:..."
```

Run it

```bash
# Start immediately
redoor agent

# or install and enable it at startup on Linux
redoor agent systemd install --start
```

A new agent waits until you approve it on the Devices page of the Web UI. Compare the key fingerprint shown there with the output of `redoor agent fingerprint` first. See [Agent trust](docs/config.md#agent-trust).
