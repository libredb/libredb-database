---
"@libredb/libredb": patch
---

A CommonJS project can load the package. `require("@libredb/libredb")`, and what TypeScript makes of an `import` in such a project, failed with `No "exports" main defined`. Node can `require()` an ES module from 22.12 on, and finds this one now.
