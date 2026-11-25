Source: https://github.com/chthollyphile/folia-major/blob/77640a4c9861df04ce1197944ce57e0ad7f56d66/src/services/onlineMusic/qq/qrcDecrypt.ts
License: AGPL-3.0
Adaptation: TypeScript transpiled to JavaScript, bounded QRC input and decompression to 1 MiB via node:zlib inflateSync to tolerate 3DES block padding trailing bytes while rejecting malformed ciphertext and corrupt compressed streams
