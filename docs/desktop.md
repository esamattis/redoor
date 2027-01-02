# Desktop app

The desktop app is Redoor for one computer. It runs the ordinary Redoor server inside the app and shows its web UI in a window. There is nothing to configure and no login.

It runs on macOS 12 or newer on Apple Silicon, and on Linux on x86_64 and arm64.

## Install

Download the package from [releases](https://github.com/esamattis/redoor/releases).

| System | Package |
| --- | --- |
| macOS (Apple Silicon) | `redoor-desktop-aarch64-macos.dmg` |
| Debian, Ubuntu | `redoor-desktop-x86_64-linux.deb` or `redoor-desktop-aarch64-linux.deb` |
| Fedora, openSUSE | `redoor-desktop-x86_64-linux.rpm` or `redoor-desktop-aarch64-linux.rpm` |
| Other Linux distributions | `redoor-desktop-x86_64-linux.AppImage` or `redoor-desktop-aarch64-linux.AppImage` |

The Linux packages need glibc 2.35 or newer, for example Ubuntu 22.04 or Debian 12. The `.deb` and `.rpm` packages also need WebKitGTK 4.1 from the distribution, which the package manager installs.

`SHA256SUMS` on the release page has the checksums of all files:

```bash
sha256sum --check --ignore-missing SHA256SUMS        # Linux
shasum -a 256 --check --ignore-missing SHA256SUMS    # macOS
```

### macOS

Open the `.dmg` and drag Redoor to Applications.

If the release is not notarized by Apple, macOS refuses to open the app the first time:

1. Open Redoor and close the warning with **Done**.
2. Open **System Settings > Privacy & Security** and scroll to **Security**.
3. Click **Open Anyway** next to the message about Redoor and confirm.

On macOS 14 and older you can instead Control-click the app in Finder and choose **Open**. Do this only for a file you downloaded from the release page. macOS asks again after an update.

### Debian and Ubuntu

```bash
sudo apt install ./redoor-desktop-x86_64-linux.deb
```

### Fedora and openSUSE

The packages are not signed, which `zypper` has to be told.

```bash
sudo dnf install ./redoor-desktop-x86_64-linux.rpm                            # Fedora
sudo zypper install --allow-unsigned-rpm ./redoor-desktop-x86_64-linux.rpm    # openSUSE
```

### AppImage

```bash
chmod +x redoor-desktop-x86_64-linux.AppImage
./redoor-desktop-x86_64-linux.AppImage
```

If it reports that FUSE is missing, install your distribution's FUSE 2 library or start it with `--appimage-extract-and-run`.

## Differences from the server

- **No login.** The app signs its own windows in. Opening its address in a browser does not give access, because other programs and users of the computer can reach that address too.
- **This computer is always there.** Its device starts with the app and can be restarted, but not stopped or deleted. Other devices are added over SSH and start when you start them.
- **Quit stops everything.** Terminals, language servers, the server and its agents end, also on SSH devices. Quit in the menu first asks if there are unsaved files, transfers or commands running in terminals. Quitting from the macOS Dock or logging out does not ask. On macOS, closing the last window leaves the app running in the Dock; on Linux it quits.
- **Only this computer can connect.** The server listens on `127.0.0.1` without TLS, so standalone agents and browsers on other machines cannot reach it. Use the [server](../README.md#server) for that.
- **The vault opens with a passphrase only.** Passkeys do not work in the app. See [Vault and encrypted files](vault.md).
- **There is no `config.toml`.** The app neither reads nor creates one.

Downloads are saved to your Downloads directory.

## Data and logs

The app keeps its data separate from an installed server and the CLI:

| Path | Content |
| --- | --- |
| `~/.local/share/redoor-desktop` | Devices, keys, the vault and settings |
| `~/.local/share/redoor-desktop/server.log` | Server log |
| `~/.local/share/redoor-desktop-dev_…/agent.log` | Log of the agent of this computer |

The paths are the same on macOS and Linux. Back up the first directory; without it, encrypted files cannot be opened unless you have a [vault backup](vault.md#backups). Uninstalling the app leaves the data in place.

When the server cannot start, the window shows the reason, the path of the log and a **Retry** button. Messages of the app itself go to stderr, so start it from a terminal to see them.

## Update

The app does not update itself. Quit it, then install the new package over the old one in the same way. On macOS, replace the app in Applications. The data stays.

## macOS permissions

macOS attributes everything Redoor does to the app, including the programs you run in its terminals.

- **Files.** macOS asks when Redoor first opens Desktop, Documents, Downloads, or a network or removable volume. To reach everything, such as Mail data and other apps' files, add Redoor in **System Settings > Privacy & Security > Full Disk Access** and restart it.
- **Local Network.** macOS asks when Redoor first connects to a device on your network. Without it, SSH devices with a local address cannot be reached. Change it in **System Settings > Privacy & Security > Local Network**.

A release that is not signed with an Apple Developer ID looks like a different app to macOS after every update. If access stops working although the switch is on, remove Redoor from the list, or turn the switch off and on, and restart the app.

## Use the data of an installed server

By default the app shares nothing with a server or CLI on the same computer. Two environment variables change that:

| Variable | Default | Meaning |
| --- | --- | --- |
| `REDOOR_APP_NAME` | `redoor-desktop` | Name of the directories. `redoor` is the one an installed server uses. |
| `REDOOR_DESKTOP_USER` | `local` | Workspace to open. Devices, tokens and keys belong to a user, so give the name you sign in to the server with. |

Things to know before you combine them:

- Only one server can use the directories at a time. Stop the installed one first, for example with `redoor server systemd stop` or `redoor server launchd stop`. Otherwise the app shows an error instead of starting.
- The app ignores the server's `config.toml`, including its port, TLS and logins. Standalone agents that connect to the installed server stay disconnected while the app runs.
- Quitting the app stops the devices of that workspace with their terminals.
- Add a passphrase to the vault on the server first if it has only passkeys.
- Keep the app and the installed server on the same version.

### Set the variables on macOS

An app opened from Finder or the Dock does not see the variables of your shell. Set them for all apps, then quit Redoor and open it again:

```bash
launchctl setenv REDOOR_APP_NAME redoor
launchctl setenv REDOOR_DESKTOP_USER admin
```

They last until you restart the computer. Remove them with `launchctl unsetenv`.

Or start the app from a terminal:

```bash
REDOOR_APP_NAME=redoor REDOOR_DESKTOP_USER=admin \
  /Applications/Redoor.app/Contents/MacOS/redoor-desktop
```

### Set the variables on Linux

From a terminal (use the path of the AppImage if you have that):

```bash
REDOOR_APP_NAME=redoor REDOOR_DESKTOP_USER=admin redoor-desktop
```

For the application menu, copy the desktop entry of the `.deb` or `.rpm` package:

```bash
mkdir -p ~/.local/share/applications
cp /usr/share/applications/Redoor.desktop ~/.local/share/applications/
```

Then change the `Exec` line of the copy:

```ini
Exec=env REDOOR_APP_NAME=redoor REDOOR_DESKTOP_USER=admin redoor-desktop
```

## Build it

The app is in `desktop/`. Building it needs the tools in `mise.toml`, Rust, Node.js and pnpm, and on macOS the Xcode command line tools. On Debian and Ubuntu, install the libraries first:

```bash
sudo apt install build-essential file libgtk-3-dev librsvg2-dev libwebkit2gtk-4.1-dev patchelf xdg-utils
```

Then run:

```bash
mise exec -- pnpm install
mise exec -- pnpm desktop:build
```

This builds the UI, a release `redoor` and the packages of your platform, and prints where they are. `--binary <path>` wraps an existing `redoor` binary instead, and `--bundles deb` builds only that package. See `--help` for the rest.
