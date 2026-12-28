---
"@libredb/libredb": patch
---

Opening a database no longer takes many times longer when its keys were written in random order. The store in memory was one sorted array, and a record that did not come last moved everything behind it, in its transaction and in every open after it. A file of 300,000 records with random keys took 52 seconds to open on Node and takes 1.2 now. Reading a key no longer copies the array either: in a store of a million records that is less than 0.1 ms instead of 3.4. The file format is the same. Two things cost more: opening a file whose keys were written in ascending order takes 10 to 17% longer, and on Bun a large database of small records takes about 40% more memory.
