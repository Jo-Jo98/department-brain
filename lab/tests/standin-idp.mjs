// A stand-in sign-in service for the lab. It behaves like Microsoft Entra ID as far as
// the server can tell: a discovery document, published signing keys, a token endpoint
// that checks PKCE and the client secret, and signed tokens with Entra's claim names
// (oid, preferred_username, roles, scp, azp).
//
// It exists so refusals can be tested. Real Entra will not issue a token from an
// unregistered app or a token with a missing claim on request. This can.
// It is NOT Entra: a pass here proves what the server does with a token of a given
// shape. It proves nothing about how a real tenant is configured.
//
// Loopback only. The signing key is made fresh on every start and never written to disk.
import { createServer } from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, sign as rsaSign } from 'node:crypto';

export const STANDIN_PORT = 3198;
export const ISSUER = `http://127.0.0.1:${STANDIN_PORT}/standin/v2.0`;
// The same made-up example IDs the user manual and the settings templates use.
export const BRAIN_APP = '00001111-aaaa-2222-bbbb-3333cccc4444';
export const AI_TOOL_APP = '11112222-bbbb-3333-cccc-4444dddd5555';
// The start script's placeholder secret (PRECHECK=1). Not a real secret.
export const CLIENT_SECRET = 'placeholder-not-a-real-secret';

const b64url = (value) => Buffer.from(value).toString('base64url');

export async function startStandIn() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }); // a key the server does not trust
  const kid = 'standin-1';
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  const codes = new Map();

  function signToken(claims, { expiresIn = 300, wrongKey = false, issuer = ISSUER } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
    const body = b64url(JSON.stringify({ iss: issuer, iat: now, nbf: now - 5, exp: now + expiresIn, ...claims }));
    const signature = rsaSign('RSA-SHA256', Buffer.from(`${header}.${body}`), wrongKey ? other.privateKey : privateKey);
    return `${header}.${body}.${signature.toString('base64url')}`;
  }

  /**
   * An access token like the one Entra gives an AI tool that acts for a person.
   * `change` overrides or removes claims: a value of undefined removes the claim.
   */
  function accessToken(person, change = {}, options = {}) {
    const claims = {
      aud: BRAIN_APP,
      azp: AI_TOOL_APP,
      scp: 'brain.access',
      oid: person.oid,
      sub: `pairwise-${person.oid}`,
      preferred_username: person.username,
      roles: person.roles,
      ver: '2.0',
      ...change,
    };
    for (const key of Object.keys(claims)) if (claims[key] === undefined) delete claims[key];
    return signToken(claims, options);
  }

  /** What the sign-in page would do after the person signs in: hand back a one-time code. */
  function authorize(person, { nonce, challenge, change = {} }) {
    const code = randomBytes(16).toString('hex');
    codes.set(code, { person, nonce, challenge, change });
    return code;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', ISSUER);
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/standin/v2.0/.well-known/openid-configuration') {
      json(200, {
        issuer: ISSUER,
        authorization_endpoint: `http://127.0.0.1:${STANDIN_PORT}/standin/authorize`,
        token_endpoint: `http://127.0.0.1:${STANDIN_PORT}/standin/token`,
        jwks_uri: `http://127.0.0.1:${STANDIN_PORT}/standin/keys`,
      });
      return;
    }
    if (url.pathname === '/standin/keys') { json(200, { keys: [jwk] }); return; }
    if (url.pathname === '/standin/token' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      const issued = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!issued || form.get('grant_type') !== 'authorization_code' || form.get('client_id') !== BRAIN_APP
          || form.get('client_secret') !== CLIENT_SECRET || challenge !== issued.challenge) {
        json(400, { error: 'invalid_grant', error_description: 'stand-in: code, client, secret or PKCE did not match' });
        return;
      }
      const claims = {
        aud: BRAIN_APP,
        nonce: issued.nonce,
        oid: issued.person.oid,
        sub: `pairwise-${issued.person.oid}`,
        preferred_username: issued.person.username,
        roles: issued.person.roles,
        ver: '2.0',
        ...issued.change,
      };
      for (const key of Object.keys(claims)) if (claims[key] === undefined) delete claims[key];
      json(200, { token_type: 'Bearer', expires_in: 300, id_token: signToken(claims) });
      return;
    }
    json(404, { error: 'not_found' });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(STANDIN_PORT, '127.0.0.1', resolve);
  });

  return {
    accessToken,
    authorize,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
