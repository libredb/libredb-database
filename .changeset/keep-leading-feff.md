---
"@libredb/libredb": patch
---

Keep U+FEFF at the beginning of a text. The lenses and the CLI dropped it from keys, values and ids when they read them back, so a key that `prefix()` returned was not the one that `get()` finds, and `libredb export` lost one of two keys that differ in nothing else. The files were always right: what was stored before reads back whole now.
