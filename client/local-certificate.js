import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';

// DER, see RFC 5280 section 4.1. Only the few types a bare certificate needs.
function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  if (body.length < 128) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const size = Buffer.from(body.length.toString(16).padStart(4, '0'), 'hex');
  return Buffer.concat([Buffer.from([tag, 0x80 | size.length]), size, body]);
}
const sequence = (...parts) => der(0x30, ...parts);
const time = date => der(0x17, Buffer.from(date.toISOString().replace(/[-:T]|\.\d+/g, '').slice(2)));
const COMMON_NAME = Buffer.from('0603550403', 'hex');
const ECDSA_SHA256 = Buffer.from('06082a8648ce3d040302', 'hex');

/**
 * A fresh self-signed certificate. The key never leaves this process. Without
 * any subject alternative name, the browser has no reason to reuse an HTTP/2
 * connection for a second host.
 */
export function createLocalCertificate(now = Date.now()) {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve:'P-256'});
  const day = 24 * 60 * 60 * 1000;
  const name = sequence(der(0x31, sequence(COMMON_NAME, der(0x0c, Buffer.from('Playwright in Blood client certificates')))));
  const serial = randomBytes(16);
  serial[0] = serial[0] & 0x7f | 0x40; // Positive, without a leading zero.
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    sequence(ECDSA_SHA256),
    name,
    sequence(time(new Date(now - day)), time(new Date(now + 365 * day))),
    name,
    publicKey.export({type:'spki', format:'der'}),
  );
  const signature = der(0x03, Buffer.from([0]), sign('sha256', body, privateKey));
  const base64 = sequence(body, sequence(ECDSA_SHA256), signature).toString('base64');
  return {
    key: privateKey.export({type:'pkcs8', format:'pem'}),
    cert: '-----BEGIN CERTIFICATE-----\n' + base64.match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----\n',
  };
}
