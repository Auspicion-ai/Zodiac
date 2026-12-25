import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServiceHarness,
  ownerAuthority,
  WIKI_A,
  WIKI_B,
  TENANT_A,
  TENANT_B,
} from './harness.ts';
import { RouteRegistry } from '../../src/service-api/index.ts';
import { operationTopAllowedKeys, operationCommandAllowedKeys } from '../../src/service-api/transport/operation-schemas.ts';

const PATH_VALUES: Record<string, string> = {
  wikiId: WIKI_A,
  sourceWikiId: WIKI_A,
  targetWikiId: WIKI_B,
  snapshotId: 'snap-1',
  restoreId: 'restore-1',
  settingKey: 'theme',
  referenceId: 'ref-1',
  bindingId: 'binding-1',
  grantId: 'grant-1',
  accountId: 'acct-editor',
  deviceId: 'device-1',
  secondFactorId: 'sf-1',
  tenantId: TENANT_A,
};

const SECOND_FACTOR = { method: 'totp', proof: 'secret-second-factor-proof' };
const OIDC_COMMAND = {
  command: {
    providerId: 'oidc',
    callback: { code: 'oidc-code', state: 'oidc-state', browserBinding: 'browser-binding' },
  },
};

function samplePayloads(): Record<string, Record<string, unknown>> {
  return {
    getHealth: {},
    getReadiness: {},
    getParitySurface: {},
    composeBackupSnapshot: { posture: 'direct', secondFactor: SECOND_FACTOR },
    composeListSnapshots: {},
    composeVerifySnapshot: { secondFactor: SECOND_FACTOR },
    composePruneSnapshots: { snapshotIds: ['snap-1'], secondFactor: SECOND_FACTOR },
    composeRestoreStore: {
      restoreId: 'restore-1',
      snapshotId: 'snap-1',
      scope: 'whole_store',
      secondFactor: SECOND_FACTOR,
    },
    composeGetRestoreStatus: {},
    composeReconcileRestore: {},
    composeQuarantineWiki: { restoreRef: 'restore-1' },
    composeRebuildCatalog: {},
    composeSyncCatalog: {},
    composeGetCatalogState: {},
    composeQueryPrivate: { query: { text: 'x' } },
    composeQueryPublic: { query: { text: 'x' } },
    composeExportSnapshot: { limit: 10 },
    composeReadSettings: {},
    composeReplaceSetting: { schemaId: 'schema', version: 1, value: { color: 'blue' } },
    composeRetireSetting: { schemaId: 'schema' },
    composeGetPublicationState: {},
    composeTransitionPublication: { to: 'published', step: 'request' },
    composeReprojectPublished: {},
    composeCheckPublicationGate: { path: 'searchability' },
    composePublicFactSheet: {},
    composeGateCitation: {},
    composeCheckPublicPublicationGate: { path: 'vector_egress' },
    composePullPublishedChanges: {},
    composeResyncPublishedFeed: {},
    composePullNotificationBatches: {},
    composeRequestDeletion: {},
    composeRunDeletionSweep: {},
    composeFinalizeWikiDeletion: {},
    composeRecordTombstonePropagation: { propagation: 'propagated' },
    composeGetDeletionSweepStatus: {},
    composeCoordinateTenantDeletion: {},
    composeInterlinkRevalidation: {},
    composeCreateLiveLink: {
      command: { sourceWikiId: WIKI_A, targetWikiId: WIKI_B, direction: 'local_to_remote' },
    },
    composeCreateCopy: {
      command: {
        sourceWikiId: WIKI_A,
        targetWikiId: WIKI_B,
        direction: 'local_to_remote',
        query: { text: 'x' },
      },
    },
    composeContinueCopy: { command: {} },
    composeResolveReference: { command: {} },
    composeResolveCapabilityLink: {
      sharedWikiId: WIKI_A,
      referenceId: 'ref-1',
      capabilityToken: 'cap-token-valid',
    },
    composePullLiveUpdate: { command: { end: 'source' } },
    composeResyncLiveLink: { command: {} },
    composeRevokeLiveLink: { command: {} },
    composeIssueCapabilityLinkGrant: { command: {} },
    composeRevokeCapabilityLinkGrant: { command: {} },
    composeListReferences: { command: {} },
    composeListCapabilityLinkGrants: { command: {} },
    composeCrossInstanceCatalogPage: { localWikiId: WIKI_A, targetWikiId: WIKI_B, query: { text: 'x' } },
    composeCrossInstanceChanges: { localWikiId: WIKI_A, targetWikiId: WIKI_B },
    composeCrossInstancePublicGate: { localWikiId: WIKI_A, targetWikiId: WIKI_B, path: 'searchability' },
    composeFetchTargetAuthority: {
      localWikiId: WIKI_A,
      targetWikiId: WIKI_B,
      targetTenantId: TENANT_B,
      targetReference: 'ref-literal',
      capabilityToken: 'remote-cap-token',
      bindingScope: 'interlink.reference',
    },
    composeIssueCrossTenantCapabilityBinding: {
      targetTenantId: TENANT_B,
      targetWikiId: WIKI_B,
      targetReference: 'ref-literal',
      scope: 'interlink.reference',
    },
    composeVerifyCrossTenantCapabilityBinding: {
      token: 'cross-tenant-token-valid',
      targetTenantId: TENANT_B,
      targetWikiId: WIKI_B,
      targetReference: 'ref-literal',
      scope: 'interlink.reference',
    },
    composeRevokeCrossTenantCapabilityBinding: {},
    composeAdvertiseWiki: { advertiseVectors: false },
    composeWithdrawWiki: {},
    composeGetDiscoveryRecord: {},
    composeRecoverEscrowKey: { secondFactor: SECOND_FACTOR },
    composeProvisionTenantWiki: {
      wikiName: 'Test Wiki',
      requestedRegion: 'us-east',
      escrowWrappedKey: 'escrow-wrap',
    },
    composeLiftWikiEncryption: { confirmIrreversibleLift: true, acknowledgeLiftHazard: true },
    composeIssueRepositoryKeyCapability: {
      operation: 'repository.encrypt',
      secondFactor: SECOND_FACTOR,
    },
    composeCreateLocalAccount: { command: { login: 'user', password: 'password' } },
    composeAuthenticateLocalAccount: { command: { login: 'user', password: 'password' } },
    composeAuthenticateOidcCallback: OIDC_COMMAND,
    composeLinkOidcSubject: OIDC_COMMAND,
    composeEnrollDevice: { command: { label: 'laptop' } },
    composeRevokeDevice: { command: {} },
    composeEnrollSecondFactor: { command: { method: 'totp', proof: '123456' } },
    composeRevokeSecondFactor: { command: {} },
    composeGetTenantRecord: { command: {}, localWikiId: WIKI_A },
    composeSetWikiAclRow: { command: { role: 'editor' } },
    composeRevokeWikiAclRow: { command: {} },
    composeGetAclRow: { command: {} },
    composeIssueCapabilityGrant: { command: { scope: 'read' } },
    composeRevokeCapabilityGrant: { command: {} },
    composeGetKeyRecord: { command: {} },
  };
}

const PRE_AUTH_OPS = new Set([
  'getHealth',
  'getReadiness',
  'getParitySurface',
  'composeCreateLocalAccount',
  'composeAuthenticateLocalAccount',
  'composeAuthenticateOidcCallback',
  'composePublicFactSheet',
  'composeGateCitation',
  'composeCheckPublicPublicationGate',
  'composeResolveCapabilityLink',
  'composeVerifyCrossTenantCapabilityBinding',
]);

const NO_CREDENTIAL_OPS = new Set(['composeQueryPublic']);

function pathParamsFromPattern(pattern: string): string[] {
  const names: string[] = [];
  for (const part of pattern.split('/')) {
    if (part.startsWith('{') && part.endsWith('}')) names.push(part.slice(1, -1));
  }
  return names;
}

function fillPath(pattern: string): string {
  return pattern.replace(/\{([^}]+)\}/g, (_m, name: string) => {
    const value = PATH_VALUES[name];
    assert.ok(value, `missing path value for ${name}`);
    return encodeURIComponent(value);
  });
}

test('every HTTP route happy path returns a success envelope', async () => {
  const harness = createServiceHarness();
  let liftMode = false;
  harness.override('identity.resolveAuthority', (input) => {
    const rec = input as Record<string, unknown>;
    const wiki = typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A;
    return {
      ok: true,
      value: ownerAuthority({
        wikiId: wiki,
        tenantId: wiki === WIKI_B ? TENANT_B : TENANT_A,
        encryptionLevel: liftMode ? 'client_escrow_wrapped' : 'public',
      }),
    };
  });
  const api = harness.createApi();
  const registry = new RouteRegistry();
  const payloads = samplePayloads();
  const definitions = registry.definitions().filter((d) => d.httpRoute !== undefined);
  assert.equal(definitions.length, 78);
  for (const def of definitions) {
    const operation = def.operation;
    const basePayload = payloads[operation];
    assert.ok(basePayload, `missing sample payload for ${operation}`);
    liftMode = operation === 'composeLiftWikiEncryption';
    const payload: Record<string, unknown> = structuredClone(basePayload);
    if (!PRE_AUTH_OPS.has(operation) && !NO_CREDENTIAL_OPS.has(operation)) {
      payload.credential = { kind: 'device_token', token: 'secret-device-token' };
    }
    const path = fillPath(def.httpRoute as string);
    const isGet = def.httpMethod === 'GET';
    const hasBody = !isGet || Object.keys(payload).length > 0;
    const bytes = hasBody
      ? new TextEncoder().encode(JSON.stringify(payload))
      : new Uint8Array(0);
    const env = await api.httpAdapter.handle({
      bytes,
      headers: { method: def.httpMethod as string, path },
    });
    assert.equal(
      env.ok,
      true,
      `${operation} ${def.httpMethod} ${def.httpRoute} -> ${JSON.stringify(env)}`,
    );
    liftMode = false;
  }
});

test('every exposed MCP tool happy path returns a success envelope', async () => {
  const harness = createServiceHarness();
  let liftMode = false;
  harness.override('identity.resolveAuthority', (input) => {
    const rec = input as Record<string, unknown>;
    const wiki = typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A;
    return {
      ok: true,
      value: ownerAuthority({
        wikiId: wiki,
        tenantId: wiki === WIKI_B ? TENANT_B : TENANT_A,
        encryptionLevel: liftMode ? 'client_escrow_wrapped' : 'public',
      }),
    };
  });
  const api = harness.createApi();
  const registry = new RouteRegistry();
  const payloads = samplePayloads();
  const exposed = registry.entries().filter((entry) => entry.mcpTool !== undefined);
  assert.equal(exposed.length, 49);
  for (const entry of exposed) {
    const def = registry.definitions().find((d) => d.operation === entry.operationClass);
    assert.ok(def);
    const operation = def.operation;
    liftMode = operation === 'composeLiftWikiEncryption';
    const args: Record<string, unknown> = structuredClone(payloads[operation] ?? {});
    const pathParams = def.httpRoute ? pathParamsFromPattern(def.httpRoute) : [];
    for (const name of pathParams) {
      const value = PATH_VALUES[name];
      assert.ok(value, `missing path value for ${name}`);
      if (operation.startsWith('compose') && operationTopAllowedKeys(operation as never).includes(name)) {
        args[name] = value;
      } else if (
        operation.startsWith('compose') &&
        operationCommandAllowedKeys(operation as never).includes(name)
      ) {
        if (args.command && typeof args.command === 'object') {
          args.command = { ...(args.command as Record<string, unknown>), [name]: value };
        } else {
          args[name] = value;
        }
      }
    }
    if (!PRE_AUTH_OPS.has(operation) && !NO_CREDENTIAL_OPS.has(operation)) {
      args.credential = { kind: 'device_token', token: 'secret-device-token' };
    }
    const bytes = new TextEncoder().encode(JSON.stringify(args));
    const env = await api.mcpAdapter.handle({
      bytes,
      toolName: entry.mcpTool as string,
      arguments: args,
    });
    assert.equal(
      env.ok,
      true,
      `${entry.mcpTool} (${operation}) -> ${JSON.stringify(env)}`,
    );
    liftMode = false;
  }
});
