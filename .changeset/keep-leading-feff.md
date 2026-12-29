---
"@libredb/libredb": patch
---

Keep U+FEFF at the beginning of a text. The lenses and the CLI dropped it from keys, values and ids when they read them back, so a key that `prefix()` returned was not the one that `get()` finds, and `libredb export` lost one of two keys that differ in nothing else. The files were always right: what was stored before reads back whole now.

This can stop a program that ran before. Many text files begin with this character, the byte order mark, and a text that was read from one and stored through `kv` now comes back with it. `JSON.parse` refuses it there, so take it off first: `text.replace(/^\ufeff/, "")`. `doc` reads such a document as before.
