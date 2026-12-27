import path from 'node:path';

// @electron/asar's nested reads and listing use native separators on Windows.
export const nativeAsarPath = (entry) => entry.split('/').join(path.sep);
export const portableAsarPath = (entry) => entry.split(path.sep).join('/');
