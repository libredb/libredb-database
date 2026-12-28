---
"@libredb/libredb": patch
---

Opening a database no longer takes many times longer when its keys were written in random order. The store in memory was one sorted array, and a record that did not come last moved everything behind it, in its transaction and in every open after it. A file of 300,000 records with random keys took 11 to 55 seconds to open on Node and takes 1.2 now. Reading a key no longer copies the array either: in a store of a million records that is less than 0.1 ms instead of 3.4. The file format is the same. Two things cost more. A file in which most records overwrite others takes up to 14% longer to open, and about a third longer on Node when the values are only a few bytes. And 100,000 small records take 122 MiB of memory instead of 100 on Node, and 45 instead of 35 on Bun.
