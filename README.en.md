# Screenshot to composer

English | [中文](README.md)

Adds a camera control beside the composer's send area. Click it and the Harness window minimizes first; a region picker appears over the frozen desktop. Drag a rectangle and the crop drops straight into the chat box as an image attachment, ready to send. Press `Esc` or right-click to cancel.

![Camera control and region picker](docs/preview.png)

## Install

Windows only: requires Harness Desktop, or `dsh web` running on Windows.

- **Local directory**: Plugins → Add plugin → select this repository folder.
- **From GitHub**: install target
  `git+https://github.com/FinX141/dsh-screenshot-capture.git`

Then confirm the `screenshot-capture` row is enabled on the Plugins page and open a new session — the camera button appears next to the send control.

## What it does

- **Minimize**: clicking minimizes the Harness window first, so it never appears in its own screenshot; the window comes back when the picker closes, keeping its maximized state.
- **Rectangle selection**: the size is shown while you drag; `Esc` or right-click cancels, and 120 seconds of inactivity cancels automatically. The hint line follows the UI language (Chinese / English).
- **Straight to attachment**: no image file is written — no screenshot folder, no temporary PNG. The bitmap is cropped and encoded to PNG in memory, then handed to the composer's own paste intake as a draft attachment.
- **Failure feedback**: if the capture fails, or the composer cannot accept an attachment right now, a notice appears at the bottom of the UI.

## About "no local files"

The plugin itself writes nothing to disk. Once the screenshot becomes an attachment, though, it is taken over by Harness's session attachment storage exactly like a pasted image, and is kept with the session history after you send it. That is a consequence of it becoming a chat attachment, not a separate screenshot file. If you don't even want the attachment stored, don't send it, or remove the image from the draft.

## Platform and limits

- Windows only. Requires `pwsh` (PowerShell 7) or the built-in Windows PowerShell.
- Auto-minimize needs a desktop window whose title ends with `DeepSeek Harness`; when the Web UI is open in a browser the plugin cannot minimize it, so the screenshot may include the current window.
- The capture travels only over an authenticated loopback route; nothing is uploaded to an external service.
- Disabling the plugin removes the button; images already inserted into a draft are unaffected.

## Implementation

- `capture.ps1`: PowerShell + WinForms. Sets per-monitor DPI awareness, grabs the full screen into an in-memory bitmap, shows the frozen desktop with the selection layer, crops by physical pixels and encodes PNG — no file is written at any point. A `-RestoreOnly` fallback puts the window back if the capture process is killed.
- `index.js`: registers the authenticated route at `/api/screenshot-capture/region`, runs the helper process one capture at a time, and returns the PNG bytes as the response body.
- `client.js`: registers the camera button at `conversation.input.right`, wraps the response in a `File` and hands it to the composer's paste intake.

## Uninstall

Disable or remove the plugin on the **Plugins** page; deleting the package directory does not affect images in past sessions.
