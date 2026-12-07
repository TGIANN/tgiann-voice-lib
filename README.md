# TGIANN Voice Lib

Server-side voice capture for FiveM. It listens to the FXServer's embedded Mumble server, keeps the voices of the
players near a target (plus any players you name, such as the other side of a phone call) and turns them into a
small recording. TGIANN Bodycam (body camera footage) and TGIANN Phone (call recordings, voice memos) use it.

Licensed under the [LGPL-3.0](COPYING.LESSER): use it from any script, open or closed; changes to the library itself
stay open.

## Features

- **Proximity capture:** the voices of everyone within a radius of the target, refreshed as players move, plus a set
  of players captured wherever they are.
- **Small files:** every stretch of speech is re-encoded to low-bitrate mono Opus (12 kbps by default) in an Ogg
  container, which the browser decodes natively. A silent capture is a header only.
- **Storage:**
  - on this server (`server`), streamed to players over the game connection, no web server needed;
  - a Discord webhook (`webhook`);
  - [Fivemanage](https://fivemanage.com) (`fivemanage`).
- **Straight to a client:** a capture can also skip storage and go to one player's NUI as base64 over a latent event.
- **Recordings per script:** files stored on the server sit under `recordings/<calling resource>/`, and a script can
  only stream or delete its own.
- The Mumble connection is open only while at least one capture runs.

## Requirements

- An FXServer with the embedded Mumble voice server (the default, used by pma-voice and others).
- No Lua or Node dependencies: the recorder is one bundled file.

## Installation

1. Download `tgiann-voice-lib.zip` from the [latest release](../../releases/latest) and put `tgiann-voice-lib` in your
   resources folder.
2. Add to `server.cfg`, before the scripts that use it:

   ```cfg
   set mumble_allowExternalConnections true
   ensure tgiann-voice-lib
   ```

   Without the convar nothing is recorded, and the console says so every minute.

## Configuration

`config.lua` is loaded on the server only, so the keys in it never reach the players.

| Setting | What it does |
|---|---|
| `mumbleHost` | host of the embedded Mumble server, normally `127.0.0.1` |
| `mumblePort` | `"auto"` reads `endpoint_add_tcp` from `server.cfg`, else tries 30120-30130; or the port number |
| `storage.type` | `"server"`, `"webhook"` or `"fivemanage"` |
| `storage.server.transferBps` | bandwidth used when a stored recording is streamed to a player |
| `storage.webhook.url` | Discord webhook url |
| `storage.fivemanage.api` | Fivemanage media API key |

Some hosts do not let the server read its own `server.cfg`. If the console asks for it, write the game port in
`mumblePort`.

## API

Server exports of `tgiann-voice-lib`. The calling resource is found with `GetInvokingResource()`.

| Export | What it does |
|---|---|
| `StartVoiceCapture(targetSrc, radius, bitrate?, extraSources?)` | starts capturing around a player. `bitrate` in bps (6000-128000, default 12000); `extraSources` are captured at any distance |
| `SetVoiceCaptureSources(targetSrc, extraSources)` | replaces the distance-independent players of a running capture |
| `StopVoiceCapture(targetSrc)` | stops and throws the capture away |
| `StoreVoiceCapture(targetSrc, fileName, cb)` | stops and stores per `config.storage`; `cb(url \| nil, durationMs, err \| nil)`. With `server` the url is a path (`/tgiann-voice-lib/recordings/...`) |
| `SendVoiceCaptureToClient(targetSrc, viewerSrc, eventName, bps?)` | stops and sends the file to a client as base64 on `eventName`; `false` when no capture ran |
| `SendStoredVoiceToClient(viewerSrc, url, eventName)` | streams a `server` recording of the caller to a client; `false` when it is not one or is missing |
| `DeleteStoredVoice(url)` | deletes a `server` recording of the caller |

Getting the url from Lua:

```lua
local p = promise.new()
exports["tgiann-voice-lib"]:StoreVoiceCapture(src, "call_" .. os.time(), function(url, durationMs, err)
    p:resolve({ url = url, durationMs = durationMs, err = err })
end)
local result = Citizen.Await(p)
```

### File format

```
"BCV2" | uint32 segmentCount
segmentCount * ( uint32 startMs | uint16 speakerServerId | uint32 byteLength )
the Ogg Opus data of every segment, back to back
```

A segment is one stretch of speech of one player (a silence over 300 ms starts a new one), 24 kHz mono. Play each with
`AudioContext.decodeAudioData` at its `startMs`.

## Building

The recorder source is in `tgiann-voice-lib/recorder` (TypeScript, bundled with tsdown).

```sh
cd tgiann-voice-lib/recorder
bun install
bun run build   # writes tgiann-voice-lib/server/recorder.js and the Opus wasm
```

## Third-party code

The bundle includes [opusscript](https://github.com/abalabahaha/opusscript) (MIT), which contains
[libopus](https://opus-codec.org) (BSD 3-Clause).

## License

Copyright (C) TGIANN.

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Lesser General
Public License as published by the Free Software Foundation, version 3 ([COPYING.LESSER](COPYING.LESSER), which
builds on the GNU General Public License in [COPYING](COPYING)).

Contributions: see [CONTRIBUTING.md](CONTRIBUTING.md).
