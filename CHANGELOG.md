# Changelog

All notable changes to this project are listed here. Versions follow [semantic versioning](https://semver.org/).

## [1.0.7] - 2026-12-12

### Added
- **Saved transcripts.** Completed transcripts are saved locally (up to 200 messages) so they appear immediately after reloading Instagram, with a counter and **Clear** button in the settings panel.
- **Cancel** button on queued or running transcriptions, and **Re-transcribe** button next to **Copy** on finished transcripts.
- **WebGPU / CPU** hardware acceleration badge in the settings panel.
- You can now delete any downloaded model from the settings panel, including the currently selected one.

### Changed
- **Automatic memory cleanup.** The Whisper model and offscreen worker are automatically unloaded after 5 minutes of inactivity to free RAM/VRAM.
- Audio decoding now runs in parallel with model loading, and decoded audio is cached briefly so **Compare models** does not fetch and decode the same message twice.
- Improved MV3 service worker messaging with keepalive heartbeats so long model downloads and transcriptions do not drop their response channel.
- Reduced background overhead by filtering DOM observation to `/direct` routes and tightening network/postMessage checks.

### Fixed
- Double-clicking **Transcribe** no longer starts duplicate transcriptions.
- Stereo voice messages are now downmixed to mono instead of dropping the right channel, and empty audio files fail cleanly.
- Queued transcriptions are cancelled automatically if the Instagram tab is closed.
- Temporary ONNX tensors are explicitly disposed after language detection.
- Added an `<audio>` DOM element fallback when resolving a voice message's audio URL.

## [1.0.6] - 2026-11-18

### Added
- **Update notifications.** Once a day, the extension checks GitHub for a new version. When one is out, a **NEW** badge appears on its icon and the settings show a download link and how to install it. It can be turned off in the settings (**Updates**).

## [1.0.5] - 2026-11-17

### Changed
- **License:** the project is now released under the GNU General Public License v3.0, an OSI-approved open-source license. Anyone can use, modify and share it, and every copy or modified version must stay open source under the same license.

## [1.0.4] - 2026-11-17

### Changed
- **License:** the MIT license now carries the Commons Clause. The code stays open and free to use, modify and share, but nobody may sell the extension or a product built mainly on it. The release zip now includes the license.

## [1.0.3] - 2026-11-17

### Added
- **Copy** button next to each transcript.
- New icon on the **Transcribe** button: a waveform turning into text, matching the extension's logo.
- GitHub link with the version number in the settings panel.

### Fixed
- Choosing Cantonese with the *Fast* model, which does not support it, now falls back to automatic detection instead of failing.
- The settings panel footer no longer wraps awkwardly in some languages.

## [1.0.2] - 2026-11-17

### Changed
- The progress bar now shows the elapsed time instead of an estimate of the time remaining, which was never reliable.

### Fixed
- Two transcriptions started at the same moment right after the browser opened could fail with "Only a single offscreen document may be created".

## [1.0.1] - 2026-11-17

### Fixed
- A transcription in progress was lost when Instagram re-rendered the conversation, for example after clicking **Reply**.

### Added
- Transcriptions waiting their turn show how many are ahead of them.

## [1.0.0] - 2026-11-17

First public release.

- **Transcribe** button under every voice message on instagram.com, including messages received while the conversation is open.
- On-device transcription with Whisper large-v3-turbo (*Accurate*) or Whisper small (*Fast*), using WebGPU when available.
- Automatic language detection across 99 languages, or a fixed spoken language.
- Live progress bar, model manager with disk usage, and compare mode.
- Interface in English, French, Spanish, German, Italian, Portuguese (Brazil), Turkish and Japanese.

[1.0.7]: https://github.com/Raitofod/voice-transcripts-for-instagram/releases/tag/v1.0.7
[1.0.6]: https://github.com/Raitofod/voice-transcripts-for-instagram/releases/tag/v1.0.6
[1.0.5]: https://github.com/Raitofod/voice-transcripts-for-instagram/releases/tag/v1.0.5
[1.0.4]: https://github.com/Raitofod/voice-transcripts-for-instagram/releases/tag/v1.0.4
[1.0.3]: https://github.com/Raitofod/voice-transcripts-for-instagram/releases/tag/v1.0.3
[1.0.2]: https://github.com/Raitofod/voice-transcripts-for-instagram/releases/tag/v1.0.2
[1.0.1]: https://github.com/Raitofod/voice-transcripts-for-instagram/releases/tag/v1.0.1
[1.0.0]: https://github.com/Raitofod/voice-transcripts-for-instagram/releases/tag/v1.0.0
