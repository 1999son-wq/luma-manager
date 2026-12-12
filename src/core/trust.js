'use strict';
// Public keys allowed to sign catalog.json. Generate the key pair with
//   node tools/catalog-keygen.mjs
// which keeps the private key outside this repository and adds the public
// key below. Keep the old key listed for a while when you rotate keys.
//
// While this list is empty, the app only accepts catalogs when started with
// LUMA_ALLOW_UNSIGNED_CATALOG=1 (development only).

const TRUSTED_PUBLIC_KEYS = [
  // BEGIN TRUSTED KEYS
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAxqMuWWg/vUc3uss5PcML3r6JD9/4j6Hq1gFqH+VXXEs=\n-----END PUBLIC KEY-----\n",
  // END TRUSTED KEYS
];

module.exports = { TRUSTED_PUBLIC_KEYS };
