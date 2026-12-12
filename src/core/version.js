'use strict';
// Plug-in versions are dotted numbers ("1.0.13", "1.8.0"), optionally with a
// pre-release suffix ("1.1.0-beta.2"). A pre-release sorts before its release.

function parse(version) {
  const match = /^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?$/.exec(String(version || '').trim());
  if (!match) return null;
  return { parts: match[1].split('.').map(Number), pre: match[2] || '' };
}

function compare(a, b) {
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) throw new Error(`Invalid version: ${!left ? a : b}`);
  const length = Math.max(left.parts.length, right.parts.length);
  for (let i = 0; i < length; i++) {
    const diff = (left.parts[i] || 0) - (right.parts[i] || 0);
    if (diff) return diff < 0 ? -1 : 1;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre < right.pre ? -1 : 1;
}

const isValid = (version) => parse(version) !== null;

module.exports = { compare, isValid };
