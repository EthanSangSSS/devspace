import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessDeniedError, InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { authenticateClient } from "@modelcontextprotocol/sdk/server/auth/middleware/clientAuth.js";
import type { Request, Response } from "express";
import { databasePath, openDatabase } from "./db/client.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import { SqliteOAuthClientsStore, SqliteOAuthStore } from "./oauth-store.js";

const root = await mkdtemp(join(tmpdir(), "devspace-oauth-test-"));
const oauthConfig = {
  ownerToken: "test-owner-token-that-is-long-enough",
  accessTokenTtlSeconds: 3600,
  refreshTokenTtlSeconds: 2592000,
  scopes: ["devspace"],
  allowedRedirectHosts: ["chatgpt.com"],
};
const mcpUrl = new URL("https://agent.example.com/mcp");
const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";

try {
  await testDatabaseConfiguration(join(root, "database-configuration"));
  testPersistenceAndTokenHashing(join(root, "persistence"));
  testExpiredTokenCleanup(join(root, "expiration"));
  testTransactionalTokenRotation(join(root, "rotation"));
  await testProviderRestartRotationAndRevocation(join(root, "provider"));
  await testConfidentialPersistentLinking(join(root, "persistent-linking"));
} finally {
  await rm(root, { recursive: true, force: true });
}

async function testDatabaseConfiguration(stateDir: string): Promise<void> {
  const database = openDatabase(stateDir);
  try {
    assert.equal(database.sqlite.pragma("journal_mode", { simple: true }), "wal");
    assert.equal(database.sqlite.pragma("synchronous", { simple: true }), 1);
    assert.equal(database.sqlite.pragma("busy_timeout", { simple: true }), 5000);
    assert.equal(database.sqlite.pragma("foreign_keys", { simple: true }), 1);

    const migrations = database.sqlite
      .prepare("select version, name from devspace_schema_migrations order by version")
      .all();
    assert.deepEqual(migrations, [
      { version: 1, name: "workspace-state" },
      { version: 2, name: "oauth-state" },
      { version: 3, name: "local-agent-sessions" },
      { version: 4, name: "workspace-conversation-bindings" },
      { version: 5, name: "local-agent-structured-errors" },
      { version: 6, name: "local-agent-effort-rename" },
      { version: 7, name: "workspace-root-identity" },
    ]);
  } finally {
    database.close();
  }

  if (process.platform !== "win32") {
    assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
    assert.equal((await stat(databasePath(stateDir))).mode & 0o777, 0o600);
  }
}

function testPersistenceAndTokenHashing(stateDir: string): void {
  const accessToken = "access-token-example";
  const refreshToken = "refresh-token-example";
  const firstStore = new SqliteOAuthStore(stateDir);
  const firstClients = new SqliteOAuthClientsStore(firstStore, oauthConfig.allowedRedirectHosts);
  const client = firstClients.registerClient({
    redirect_uris: [redirectUri],
    client_name: "ChatGPT",
  });

  firstStore.saveTokenPair({
    accessTokenHash: hashToken(accessToken),
    accessToken: {
      clientId: client.client_id,
      scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      resource: mcpUrl.href,
    },
    refreshTokenHash: hashToken(refreshToken),
    refreshToken: {
      clientId: client.client_id,
      scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 2592000,
      resource: mcpUrl.href,
    },
  });
  firstStore.close();

  const database = openDatabase(stateDir);
  try {
    const accessHashes = database.sqlite
      .prepare("select token_hash from oauth_access_tokens")
      .pluck()
      .all() as string[];
    const refreshHashes = database.sqlite
      .prepare("select token_hash from oauth_refresh_tokens")
      .pluck()
      .all() as string[];
    assert.deepEqual(accessHashes, [hashToken(accessToken)]);
    assert.deepEqual(refreshHashes, [hashToken(refreshToken)]);
    assert.equal(accessHashes.includes(accessToken), false);
    assert.equal(refreshHashes.includes(refreshToken), false);
  } finally {
    database.close();
  }

  const restoredStore = new SqliteOAuthStore(stateDir);
  try {
    const restoredClient = restoredStore.getClient(client.client_id);
    assert.equal(restoredClient?.client_id, client.client_id);
    assert.equal(restoredStore.getAccessToken(hashToken(accessToken))?.resource, mcpUrl.href);
    assert.equal(restoredStore.getRefreshToken(hashToken(refreshToken))?.clientId, client.client_id);
  } finally {
    restoredStore.close();
  }
}

function testExpiredTokenCleanup(stateDir: string): void {
  const store = new SqliteOAuthStore(stateDir);
  const client = new SqliteOAuthClientsStore(store, oauthConfig.allowedRedirectHosts).registerClient({
    redirect_uris: [redirectUri],
  });
  const expiredAt = Math.floor(Date.now() / 1000) - 1;
  store.saveTokenPair({
    accessTokenHash: "expired-access-hash",
    accessToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt: expiredAt },
    refreshTokenHash: "expired-refresh-hash",
    refreshToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt: expiredAt },
  });
  store.close();

  const reopened = new SqliteOAuthStore(stateDir);
  try {
    assert.equal(reopened.getAccessToken("expired-access-hash"), undefined);
    assert.equal(reopened.getRefreshToken("expired-refresh-hash"), undefined);
  } finally {
    reopened.close();
  }
}

function testTransactionalTokenRotation(stateDir: string): void {
  const store = new SqliteOAuthStore(stateDir);
  try {
    const client = new SqliteOAuthClientsStore(store, oauthConfig.allowedRedirectHosts).registerClient({
      redirect_uris: [redirectUri],
    });
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    store.saveRefreshToken("old-refresh-hash", {
      clientId: client.client_id,
      scopes: ["devspace"],
      expiresAt,
    });

    assert.equal(
      store.saveTokenPair(
        {
          accessTokenHash: "new-access-hash",
          accessToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
          refreshTokenHash: "new-refresh-hash",
          refreshToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
        },
        "old-refresh-hash",
      ),
      true,
    );
    assert.equal(store.getRefreshToken("old-refresh-hash"), undefined);
    assert.ok(store.getAccessToken("new-access-hash"));
    assert.ok(store.getRefreshToken("new-refresh-hash"));

    assert.equal(
      store.saveTokenPair(
        {
          accessTokenHash: "losing-access-hash",
          accessToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
          refreshTokenHash: "losing-refresh-hash",
          refreshToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
        },
        "old-refresh-hash",
      ),
      false,
    );
    assert.equal(store.getAccessToken("losing-access-hash"), undefined);
    assert.equal(store.getRefreshToken("losing-refresh-hash"), undefined);
  } finally {
    store.close();
  }
}

async function testProviderRestartRotationAndRevocation(stateDir: string): Promise<void> {
  const firstProvider = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);
  const client = await firstProvider.clientsStore.registerClient?.({
    redirect_uris: [redirectUri],
    client_name: "ChatGPT",
  });
  assert.ok(client);

  const code = "code-test-123";
  firstProvider["codes"].set(code, {
    clientId: client.client_id,
    params: {
      redirectUri,
      codeChallenge: "challenge",
      scopes: ["devspace"],
      resource: mcpUrl,
    },
    expiresAtMs: Date.now() + 60_000,
  });
  const issued = await firstProvider.exchangeAuthorizationCode(
    client,
    code,
    undefined,
    redirectUri,
    mcpUrl,
  );
  assert.ok(issued.refresh_token);
  firstProvider.close();

  const secondProvider = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);
  try {
    const verified = await secondProvider.verifyAccessToken(issued.access_token);
    assert.equal(verified.clientId, client.client_id);

    const refreshed = await secondProvider.exchangeRefreshToken(
      client,
      issued.refresh_token,
      ["devspace"],
      mcpUrl,
    );
    assert.ok(refreshed.refresh_token);
    assert.notEqual(refreshed.access_token, issued.access_token);

    await assert.rejects(
      secondProvider.exchangeRefreshToken(client, issued.refresh_token, ["devspace"], mcpUrl),
      InvalidGrantError,
    );

    await secondProvider.revokeToken(client, { token: refreshed.access_token });
    await assert.rejects(secondProvider.verifyAccessToken(refreshed.access_token), InvalidTokenError);

    await secondProvider.revokeToken(client, { token: refreshed.refresh_token });
    await assert.rejects(
      secondProvider.exchangeRefreshToken(client, refreshed.refresh_token, ["devspace"], mcpUrl),
      InvalidGrantError,
    );
  } finally {
    secondProvider.close();
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

async function testConfidentialPersistentLinking(stateDir: string): Promise<void> {
  const googleOrigin = "https://oauth-redirect.googleusercontent.com";
  const callback = `${googleOrigin}/r/fixture`;
  const config = { ...oauthConfig, allowedRedirectHosts: ["chatgpt.com", new URL(callback).hostname] };
  const enabled = { ...config, persistentLinkingRedirectOrigins: [googleOrigin] };
  const now = Math.floor(Date.now() / 1000);
  const originalExpiry = now - 1;
  const metadata = {
    redirect_uris: [callback],
    token_endpoint_auth_method: "client_secret_post",
    client_secret: "synthetic-client-secret",
    client_secret_expires_at: originalExpiry,
  };
  const store = new SqliteOAuthStore(stateDir);
  const defaults = new SqliteOAuthClientsStore(store, config.allowedRedirectHosts);
  const optIn = new SqliteOAuthClientsStore(store, config.allowedRedirectHosts, [googleOrigin]);
  const legacyRequest = { ...metadata, devspacePersistentLinking: true };
  const legacy = defaults.registerClient(legacyRequest);
  const client = optIn.registerClient(metadata);
  try {
    assert.equal(legacy.client_secret_expires_at, originalExpiry);
    assert.equal(optIn.getClient(legacy.client_id)?.client_secret_expires_at, originalExpiry);
    assert.equal(client.client_secret_expires_at, 0);
    assert.equal(defaults.getClient(client.client_id)?.client_secret_expires_at, originalExpiry);
    assert.equal(store.getClient(client.client_id)?.client_secret_expires_at, originalExpiry);

    const mixed = optIn.registerClient({ ...metadata, redirect_uris: [callback, redirectUri] });
    assert.equal(mixed.client_secret_expires_at, originalExpiry);
    const otherPort = optIn.registerClient({
      ...metadata, redirect_uris: [`${googleOrigin}:8443/r/fixture`],
    });
    assert.equal(otherPort.client_secret_expires_at, originalExpiry);
    const publicClient = optIn.registerClient({ redirect_uris: [callback], token_endpoint_auth_method: "none" });
    assert.equal(publicClient.client_secret_expires_at, undefined);

    const googleOrigins = [
      googleOrigin,
      "https://oauth-redirect-sandbox.googleusercontent.com",
      "https://oauth-redirect-test.googleusercontent.com",
    ];
    const googleCallbacks = googleOrigins.flatMap((origin) => [`${origin}/r/fixture`, `${origin}/a/fixture`]);
    const allGoogleHosts = [...config.allowedRedirectHosts, ...googleOrigins.map((origin) => new URL(origin).hostname)];
    const partialGoogle = new SqliteOAuthClientsStore(store, allGoogleHosts, [googleOrigin]);
    const allGoogle = new SqliteOAuthClientsStore(store, allGoogleHosts, googleOrigins);
    const partialMultiOrigin = partialGoogle.registerClient({ ...metadata, redirect_uris: googleCallbacks });
    assert.equal(partialMultiOrigin.client_secret_expires_at, originalExpiry);
    assert.equal(allGoogle.getClient(partialMultiOrigin.client_id)?.client_secret_expires_at, originalExpiry);
    const fullMultiOrigin = allGoogle.registerClient({ ...metadata, redirect_uris: googleCallbacks });
    assert.equal(fullMultiOrigin.client_secret_expires_at, 0);
    assert.equal(allGoogle.getClient(fullMultiOrigin.client_id)?.client_secret_expires_at, 0);
    assert.equal(partialGoogle.getClient(fullMultiOrigin.client_id)?.client_secret_expires_at, originalExpiry);
    assert.equal(store.getClient(fullMultiOrigin.client_id)?.client_secret_expires_at, originalExpiry);

    store.saveRefreshToken(hashToken("fixture-refresh"), {
      clientId: client.client_id, scopes: ["devspace"], expiresAt: now + 60, resource: mcpUrl.href,
    });
  } finally {
    store.close();
  }

  let longExpiresAt = 0;
  const restarted = new SingleUserOAuthProvider(enabled, mcpUrl, stateDir);
  try {
    const restored = await restarted.clientsStore.getClient(client.client_id);
    assert.ok(restored);
    assert.equal(restored.client_secret_expires_at, 0);
    const clientAuth = authenticateClient({ clientsStore: restarted.clientsStore });
    async function authStatus(clientId: string, secret: string): Promise<string> {
      return new Promise((resolve) => {
        const request = { body: { client_id: clientId, client_secret: secret } } as Request;
        const response = {
          status() { return this; },
          json({ error }: { error: string }) { resolve(error); },
        } as unknown as Response;
        void clientAuth(request, response, () => resolve("ok"));
      });
    }
    assert.equal(await authStatus(legacy.client_id, metadata.client_secret), "invalid_client");
    assert.equal(await authStatus(restored.client_id, "wrong-fixture-secret"), "invalid_client");
    assert.equal(await authStatus(restored.client_id, metadata.client_secret), "ok");
    await assert.rejects(restarted.exchangeRefreshToken(legacy, "fixture-refresh"), InvalidGrantError);
    await assert.rejects(restarted.exchangeRefreshToken(restored, "fixture-refresh", ["extra"]), AccessDeniedError);
    const refreshed = await restarted.exchangeRefreshToken(restored, "fixture-refresh");
    assert.equal(refreshed.refresh_token, "fixture-refresh");
    const retried = await restarted.exchangeRefreshToken(restored, "fixture-refresh");
    assert.equal(retried.refresh_token, refreshed.refresh_token);
    assert.notEqual(retried.access_token, refreshed.access_token);
    const verified = await restarted.verifyAccessToken(refreshed.access_token);
    assert.equal(verified.clientId, client.client_id);

    const readback = new SqliteOAuthStore(stateDir);
    try {
      const grant = readback.getRefreshToken(hashToken("fixture-refresh"));
      assert.ok(grant && grant.expiresAt >= now + config.refreshTokenTtlSeconds);
      longExpiresAt = grant.expiresAt;
      assert.deepEqual(grant.scopes, ["devspace"]);
      assert.equal(grant.resource, mcpUrl.href);
    } finally {
      readback.close();
    }
  } finally {
    restarted.close();
  }

  const shorterTtlSeconds = 86400;
  const shortened = new SingleUserOAuthProvider(
    { ...enabled, refreshTokenTtlSeconds: shorterTtlSeconds }, mcpUrl, stateDir,
  );
  try {
    const restored = await shortened.clientsStore.getClient(client.client_id);
    assert.ok(restored);
    const beforeRefresh = Math.floor(Date.now() / 1000);
    const tightened = await shortened.exchangeRefreshToken(restored, "fixture-refresh");
    const afterRefresh = Math.floor(Date.now() / 1000);
    assert.equal(tightened.refresh_token, "fixture-refresh");

    const readback = new SqliteOAuthStore(stateDir);
    try {
      const grant = readback.getRefreshToken(hashToken("fixture-refresh"));
      assert.ok(grant);
      assert.ok(grant.expiresAt >= beforeRefresh + shorterTtlSeconds);
      assert.ok(grant.expiresAt <= afterRefresh + shorterTtlSeconds);
      assert.ok(grant.expiresAt < longExpiresAt);
      assert.deepEqual(grant.scopes, ["devspace"]);
      assert.equal(grant.resource, mcpUrl.href);
    } finally {
      readback.close();
    }

    await shortened.revokeToken(restored, { token: "fixture-refresh" });
    await assert.rejects(shortened.exchangeRefreshToken(restored, "fixture-refresh"), InvalidGrantError);
  } finally {
    shortened.close();
  }
}
