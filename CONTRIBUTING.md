# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Before you open a pull request

- Keep the change in the style of the file you touch, and keep it to one topic.
- Recorder changes go in `tgiann-voice-lib/recorder/src`; run `bun run build` in `tgiann-voice-lib/recorder` and commit the new `tgiann-voice-lib/server/recorder.js` with them.
- Do not change the `version` in `fxmanifest.lua`: versions are set when a release is made.
- Never commit keys, webhooks or server-specific settings.

## License of contributions

TGIANN Voice Lib is released under the [LGPL-3.0](COPYING.LESSER) (which builds on the [GPL-3.0](COPYING)). TGIANN also
uses this code in its other products, some of which are not open source.

By opening a pull request you confirm that:

1. the contribution is your own work, or you have the right to submit it, and
2. it is released under the LGPL-3.0 like the rest of this repository, and you also give TGIANN a perpetual,
   worldwide, royalty-free, irrevocable license to use, change and distribute it under other licenses,
   including in closed-source and paid products.

If you can not agree to this, please open an issue that describes the change instead.
