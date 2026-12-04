# Third-party notices

## PhotoRec / TestDisk 7.2 (GPL-2.0-or-later)
- Author: Christophe Grenier, CGSecurity. Official site: https://www.cgsecurity.org/
- The Windows release bundles the **unmodified official binaries** from https://www.cgsecurity.org/testdisk-7.2.win64.zip
- Corresponding source code: https://www.cgsecurity.org/wiki/TestDisk_Download (testdisk-7.2.tar.bz2)
- Licence text is shipped with the release at `resources/app/engines/win/COPYING.txt`.
- REZZIG Restore starts `photorec_win.exe` as a **separate process** (no linking, no code copied into this repo).
- If you receive the release zip you may request or fetch the engine source at the link above.

## Electron 33.4.11 (MIT) and Chromium
- https://github.com/electron/electron . Licences ship in the release as `LICENSE` and `LICENSES.chromium.html`.

## Clean-room statement
The interface, the FAT scanner (`src/fatscan.js`) and the NTFS scanner (`src/ntfsscan.js`) are original code written from public filesystem documentation. Only the general behaviour of commercial recovery tools (scan, preview, recover to another drive) was studied from their official public help pages. No code, text, branding or assets were copied. No cracked or pirated software was used.
