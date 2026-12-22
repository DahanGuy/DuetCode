import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidClientMetadataError, InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Request, Response } from 'express';

const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 60 * 60 * 24 * 60;
const CODE_TTL = 5 * 60;
const MAX_CLIENTS = 50;
/** Only Claude's hosted callback may receive a code. */
const CALLBACKS = new Set(['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback']);

interface Grant { clientId: string; expires: number; resource?: string }
interface State { pairingCode: string; clients: Record<string, OAuthClientInformationFull>; access: Record<string, Grant>; refresh: Record<string, Grant> }

const now = () => Math.floor(Date.now() / 1000);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('base64url');

export function stateDir(): string {
  return process.env.DUETCODE_HOME ?? join(homedir(), '.duetcode');
}

/** A single-owner OAuth server. Approving a client takes the pairing code shown in the terminal. */
export class OwnerAuth implements OAuthServerProvider {
  private readonly file = join(stateDir(), 'auth.json');
  private readonly state: State;
  private readonly requests = new Map<string, { client: OAuthClientInformationFull; params: AuthorizationParams; expires: number }>();
  private readonly codes = new Map<string, { clientId: string; params: AuthorizationParams; expires: number }>();

  constructor(private readonly resource: URL, reset = false) {
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    let saved: Partial<State> = {};
    if (!reset) {
      try {
        saved = JSON.parse(readFileSync(this.file, 'utf8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`Cannot read ${this.file}: ${(error as Error).message}. Use --reset-auth to start over.`);
      }
    }
    this.state = { pairingCode: saved.pairingCode ?? randomBytes(10).toString('hex'), clients: saved.clients ?? {}, access: saved.access ?? {}, refresh: saved.refresh ?? {} };
    this.save();
  }

  get pairingCode(): string {
    return this.state.pairingCode;
  }

  readonly clientsStore: OAuthRegisteredClientsStore = {
    getClient: (id) => this.state.clients[id],
    registerClient: (client) => {
      if (!client.redirect_uris.length || !client.redirect_uris.every((uri) => CALLBACKS.has(String(uri)))) {
        throw new InvalidClientMetadataError('Only Claude may connect to this server.');
      }
      const full = client as OAuthClientInformationFull;
      // Registration is open to the internet: keep the file bounded, dropping clients nobody approved.
      const live = new Set(Object.values(this.state.refresh).map((grant) => grant.clientId));
      const idle = Object.keys(this.state.clients).filter((id) => !live.has(id));
      while (idle.length >= MAX_CLIENTS) delete this.state.clients[idle.shift()!];
      this.state.clients[full.client_id] = full;
      this.save();
      return full;
    },
  };

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    for (const [id, request] of this.requests) if (request.expires < now() || this.requests.size > 100) this.requests.delete(id);
    const id = secret();
    this.requests.set(id, { client, params, expires: now() + CODE_TTL });
    this.page(res, id);
  }

  /** Handles the pairing form. */
  readonly approve = (req: Request, res: Response): void => {
    const id = String(req.body?.request ?? '');
    const request = this.requests.get(id);
    if (!request || request.expires < now()) {
      res.status(400).type('text').send('This sign-in request has expired. Start again from Claude.');
      return;
    }
    const given = Buffer.from(digest(String(req.body?.code ?? '').trim()));
    if (!timingSafeEqual(given, Buffer.from(digest(this.state.pairingCode)))) {
      this.page(res.status(403), id, 'That code is not right.');
      return;
    }
    this.requests.delete(id);
    const code = secret();
    this.codes.set(digest(code), { clientId: request.client.client_id, params: request.params, expires: now() + CODE_TTL });
    const target = new URL(request.params.redirectUri);
    target.searchParams.set('code', code);
    if (request.params.state) target.searchParams.set('state', request.params.state);
    res.redirect(302, target.href);
  };

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.findCode(client, code).params.codeChallenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string): Promise<OAuthTokens> {
    const grant = this.findCode(client, code);
    this.codes.delete(digest(code));
    if (redirectUri !== undefined && redirectUri !== grant.params.redirectUri) throw new InvalidGrantError('redirect_uri does not match');
    return this.issue(client.client_id);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const key = digest(refreshToken);
    const grant = this.state.refresh[key];
    if (!grant || grant.clientId !== client.client_id || grant.expires < now()) throw new InvalidGrantError('Refresh token is not valid');
    delete this.state.refresh[key];
    return this.issue(client.client_id);
  }

  async verifyAccessToken(value: string): Promise<AuthInfo> {
    const grant = this.state.access[digest(value)];
    if (!grant || grant.expires < now()) throw new InvalidTokenError('Access token is not valid');
    return { token: value, clientId: grant.clientId, scopes: [], expiresAt: grant.expires, resource: this.resource };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = digest(request.token);
    for (const grants of [this.state.access, this.state.refresh]) if (grants[key]?.clientId === client.client_id) delete grants[key];
    this.save();
  }

  private findCode(client: OAuthClientInformationFull, code: string) {
    const grant = this.codes.get(digest(code));
    if (!grant || grant.clientId !== client.client_id || grant.expires < now()) throw new InvalidGrantError('Authorization code is not valid');
    return grant;
  }

  private issue(clientId: string): OAuthTokens {
    for (const grants of [this.state.access, this.state.refresh]) for (const [key, grant] of Object.entries(grants)) if (grant.expires < now()) delete grants[key];
    const access = secret();
    const refresh = secret();
    this.state.access[digest(access)] = { clientId, expires: now() + ACCESS_TTL };
    this.state.refresh[digest(refresh)] = { clientId, expires: now() + REFRESH_TTL };
    this.save();
    return { access_token: access, token_type: 'bearer', expires_in: ACCESS_TTL, refresh_token: refresh };
  }

  /** Tokens are stored as hashes only. */
  private save(): void {
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, this.file);
  }

  private page(res: Response, request: string, error = ''): void {
    res.set({
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
    }).type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Connect to DuetCode</title><style>body{font:16px/1.5 system-ui;max-width:26rem;margin:12vh auto;padding:0 1rem;color-scheme:light dark}
input,button{font:inherit;width:100%;box-sizing:border-box;padding:.6rem;margin-top:.5rem}.e{color:#c0392b}</style>
<h1>Connect to DuetCode</h1><p>This lets Claude run tools, including shell commands, on your computer.
Only continue if you started this from your own Claude account.</p>${error ? `<p class="e" role="alert">${error}</p>` : ''}
<form method="post" action="/pair"><input type="hidden" name="request" value="${request}">
<label>Pairing code from your terminal<input name="code" autocomplete="off" autofocus required></label><button>Connect</button></form></html>`);
  }
}
