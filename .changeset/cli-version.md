---
"@libredb/libredb": minor
---

`libredb --version` prints the version, also from the standalone binary and the Docker image, where nothing else says it. And `libredb scan <path> <prefix> | head` ends quietly. It printed a stack trace when the reader closed the pipe.
