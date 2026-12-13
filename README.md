# TEROX AI Agent

Private development snapshot of TEROX 3.1.7, an Android-first assistant with a React interface and a Tauri/Rust native layer. It supports voice and chat, task previews, and device controls on configured devices. Provider access, platform permissions, and paired-device features require separate setup.

## Repository guide

- `jarvis-studio-gui/`: React/Vite interface and TypeScript agent logic.
- `jarvis-studio-gui/src-tauri/`: native platform code and Android integration.
- `jarvis-studio-gui/core/`: Rust core.
- `contracts/` and `docs/`: integration contracts and architecture.
- [Upstream guide](UPSTREAM-README.md): the source snapshot derives from JARVIS; its MIT license and attribution are retained. Upstream release links are not TEROX downloads.

## Local checks

From `jarvis-studio-gui/`, run `npm ci`, `npm run typecheck`, and `npm test`. A native Android build needs Rust, the Android SDK/NDK, and Tauri's Android prerequisites. The build command in this snapshot is `npm run android:build`. A separate signing setup is required for distribution or in-place updates.

Provider credentials, personal runtime data, signing material, APKs, and active GitHub workflows are not included. No app has been deployed or signed by placing this source in GitHub. Configure providers privately and keep any device actions limited to devices you own or are authorized to use.
