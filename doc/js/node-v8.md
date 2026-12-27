# node:v8

Source: `lib/node/v8.js` — import as `node:v8` (or `v8`); qjsm only.

`serialize(value)` and `deserialize(buffer)` of Node's [`v8`](https://nodejs.org/api/v8.html#serialization-api), over
[`structured-data`](structured-data.md) and `bjson`. The other members of Node's `v8` are not provided.

```js
import { deserialize, serialize } from 'node:v8';

deserialize(serialize(new Map([[1, /a/g]])));
```

The bytes are qjsm's own: Node cannot read them, and qjsm cannot read Node's.
