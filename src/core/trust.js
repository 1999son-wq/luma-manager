'use strict';
// Public keys allowed to sign catalog.json. Generate the key pair with
//   node tools/catalog.mjs keygen [--key FILE]
// which keeps the private key outside this repository and adds the public
// key below. Keep the old key listed for a while when you rotate keys.
//
// While this list is empty, the app only accepts catalogs when started with
// LUMA_ALLOW_UNSIGNED_CATALOG=1 (development only).

const TRUSTED_PUBLIC_KEYS = [
  // BEGIN TRUSTED KEYS
  // Everyday key, on the developer's Mac (~/.luma-manager/catalog-signing-key.pem).
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAxqMuWWg/vUc3uss5PcML3r6JD9/4j6Hq1gFqH+VXXEs=\n-----END PUBLIC KEY-----\n",
  // Backup key, kept off the Mac with its own passphrase. Use it only if the
  // everyday key is lost: sign with --key <backup file>, then ship a manager
  // update that lists a new everyday key.
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAPezL1Glqc8VLZOjYLMpiW2xLO1i30BAolaOG3WiQhjM=\n-----END PUBLIC KEY-----\n",
  // END TRUSTED KEYS
];

// Public key of the license server's token key (license-server/
// token-public-key.pem, made by license-server/tools/setup-secrets.mjs).
// Licensing stays off while this list or lumaManager.licenseUrl is empty.
const LICENSE_PUBLIC_KEYS = [
  // BEGIN LICENSE KEYS
  // luma-license.luma-license-server.workers.dev (TOKEN_SIGNING_KEY, backup in
  // ~/.luma-manager/license-secrets-backup.enc on the developer's Mac).
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAWYJ5ByjFyQJTUuS6bbY/1Y5aqRrWDmR6rzwA0uLzrzU=\n-----END PUBLIC KEY-----\n",
  // END LICENSE KEYS
];

module.exports = { TRUSTED_PUBLIC_KEYS, LICENSE_PUBLIC_KEYS };
